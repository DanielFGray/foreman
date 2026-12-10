import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { ConfigProvider, Effect, Layer, ManagedRuntime, Stdio, Stream } from "effect";
import { Command } from "effect/cli";
import { Runs } from "../runs.ts";
import { tasksCommand } from "./commands.ts";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The terminal id the commands see. Every command reads its environment from a
 * provider built here, never from the invoking terminal, so no test labels the
 * real `hc` terminal it runs in.
 */
let terminalId: string | undefined;
const testEnvironment = () =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({ env: terminalId === undefined ? {} : { HC_TERMINAL_ID: terminalId } }),
  );

/** A store file that does not exist yet: `tasks` makes it by running the migrations. */
const scratch = (() => {
  const directory = mkdtempSync(join(tmpdir(), "tasks-cli-"));
  return {
    file: join(directory, "tasks.db"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
})();
afterAll(scratch.cleanup);

/**
 * One CLI runtime for a describe block: the store layer is built on first use
 * and released after the block, so its connection and migrations are made once
 * rather than on every command. Standard input is a per-call layer, since only
 * the call that reads it needs the fake.
 */
const cli = () => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(BunServices.layer, Runs.layerAt(scratch.file)),
  );
  afterAll(() => runtime.dispose());

  const runCommand = (args: ReadonlyArray<string>, stdin?: string) => {
    const command = Command.runWith(tasksCommand, { version: "test" })(args).pipe(
      Effect.provide(testEnvironment()),
    );
    return stdin === undefined
      ? command
      : command.pipe(
          Effect.provide(Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(stdin)) })),
        );
  };

  /** What a command prints. */
  const run = async (args: ReadonlyArray<string>, stdin?: string): Promise<string> => {
    const printed: Array<string> = [];
    const original = console.log;
    console.log = (...parts: Array<unknown>) => void printed.push(parts.join(" "));
    try {
      await runtime.runPromise(runCommand(args, stdin));
    } finally {
      console.log = original;
    }
    return printed.join("\n");
  };

  /** The one-line message of the error a refused command fails with. */
  const refusal = (args: ReadonlyArray<string>) =>
    runtime.runPromise(
      runCommand(args).pipe(
        Effect.flip,
        Effect.map((error) =>
          "detail" in error ? `${String(error.id)}: ${error.detail}` : String(error),
        ),
      ),
    );

  const created = async (...args: ReadonlyArray<string>): Promise<string> =>
    /\b(?:ts|ep)-[0-9a-f]{6}\b/.exec(await run(["add", ...args]))![0];

  return { runtime, runCommand, run, refusal, created };
};

describe("tasks add, show, list and ready", () => {
  const { runtime, run, refusal, created } = cli();

  test("a new task shows with its fields and is listed and ready", async () => {
    const id = await created(
      "Write it",
      "-p",
      "a",
      "-d",
      "the body",
      "--dod",
      "it passes",
      "-l",
      "bug",
      "-l",
      "urgent",
      "--priority",
      "1",
    );
    const shown = await run(["show", id]);
    for (const expected of [
      `ID:          ${id}`,
      "Project:     a",
      "Status:      open",
      "Priority:    1",
      "bug, urgent",
      "the body",
      "it passes",
    ]) {
      expect(shown).toContain(expected);
    }
    expect((await run(["list", "-p", "a"])).split(/\s+/).join(" ")).toBe(
      `${id} open 1 a [bug] [urgent] Write it`,
    );
    expect(await run(["ready", "-p", "a"])).toContain(id);
    expect(await run(["list", "-p", "a", "-l", "bug", "-l", "nope"])).toBe("No items");
  });

  test("a proposal and a question are not ready; an epic's child shows its parent", async () => {
    const proposal = await created("Idea", "-p", "b", "--status", "proposed");
    const question = await created("Which?", "-p", "b", "-l", "question");
    const epic = await created("Big", "-p", "b", "-e");
    const child = await created("Part", "-p", "b", "--parent", epic);
    const ready = await run(["ready", "-p", "b"]);
    expect(ready).toContain(child);
    expect(ready).not.toContain(proposal);
    expect(ready).not.toContain(question);
    expect(await run(["show", child])).toContain(`Parent:      ${epic}`);
  });

  test("show --json prints one object with the children, dependencies and log", async () => {
    const epic = await created("Whole", "-p", "c", "-e", "-d", "the plan");
    const first = await created("First", "-p", "c", "--parent", epic);
    const second = await created("Second", "-p", "c", "--parent", epic);
    await run(["blocks", first, second]);
    await run(["log", second, "began"]);
    const shownEpic = JSON.parse(await run(["show", epic, "--json"]));
    expect(shownEpic).toMatchObject({ id: epic, description: "the plan", type: "epic" });
    expect([...shownEpic.children].sort()).toEqual([first, second].sort());
    const shown = JSON.parse(await run(["show", second, "--json"]));
    expect(shown).toMatchObject({
      parent: epic,
      dependencies: [first],
      dependents: [],
      children: [],
    });
    expect(shown.logs.map((log: { message: string }) => log.message)).toEqual(["began"]);
  });

  test("show prints a task's agent runs with their rung, exit and commit", async () => {
    const task = await created("Worked", "-p", "c");
    await runtime.runPromise(
      Effect.gen(function* () {
        const runs = yield* Runs;
        yield* runs.openRun({
          project: "c",
          task,
          slice: "Worked",
          kind: "pi",
          pool: "Pool",
          model: "m1",
          rung: "cheap",
          node: "author",
          work: "build",
        });
        yield* runs.nameExit(task, { ending: "done", commit: "0123456789abcdef" });
      }),
    );
    const shown = JSON.parse(await run(["show", task, "--json"]));
    expect(shown.runs).toMatchObject([
      { role: "author", rung: "cheap", ending: "done", commit: "0123456789abcdef", open: true },
    ]);
    expect(await run(["show", task])).toContain("author cheap open 01234567");
  });

  test("a bad parent or priority is refused in one line", async () => {
    const task = await created("Plain", "-p", "c");
    expect(await refusal(["add", "x", "-p", "c", "--parent", task])).toContain(
      "parent must be an epic",
    );
    expect(await refusal(["add", "x", "-p", "c", "--priority", "7"])).toContain(
      "invalid priority 7",
    );
  });
});

describe("tasks status changes", () => {
  const { run, refusal, created } = cli();

  test("start and done follow the task machine, and start takes done work again", async () => {
    const id = await created("Flow", "-p", "d");
    expect(await run(["start", id])).toBe(`Started ${id}`);
    expect(await run(["show", id])).toContain("Status:      in_progress");
    await run(["done", id]);
    expect(await run(["list", "-p", "d", "--status", "done"])).toContain(id);
    expect(await run(["start", id])).toBe(`Started ${id}`);
    expect(await run(["show", id])).toContain("Status:      in_progress");
    await run(["open", id]);
    expect(await run(["list", "-p", "d", "--status", "open"])).toContain(id);
  });

  test("a refused move names the status and the command", async () => {
    const id = await created("Stuck", "-p", "d");
    await run(["start", id]);
    expect(await refusal(["start", id])).toBe(
      `${id}: cannot start an item that is in_progress; run tasks open ${id}, then tasks start ${id}`,
    );
    expect(await refusal(["start", "ts-000000"])).toBe("ts-000000: item not found: ts-000000");
  });

  test("propose, draft and cancel move an open task, and cancel logs its reason", async () => {
    const id = await created("Maybe", "-p", "d");
    await run(["propose", id]);
    expect(await run(["show", id])).toContain("Status:      proposed");
    await run(["draft", id]);
    expect(await run(["show", id])).toContain("Status:      draft");
    await run(["cancel", id, "no", "longer", "needed"]);
    const shown = await run(["show", id]);
    expect(shown).toContain("Status:      canceled");
    expect(shown).toContain("Canceled: no longer needed");
  });

  test("cancel takes many ids, logs the flag's reason on each, and applies all or none", async () => {
    const first = await created("Dup one", "-p", "d");
    const second = await created("Dup two", "-p", "d");
    expect(await run(["cancel", first, second, "--reason", "superseded"])).toBe(
      `Canceled ${first}: superseded\nCanceled ${second}: superseded`,
    );
    expect(await run(["show", first])).toContain("Canceled: superseded");
    expect(await run(["show", second])).toContain("Status:      canceled");

    const kept = await created("Kept", "-p", "d");
    expect(await refusal(["cancel", kept, "ts-000000"])).toBe(
      "ts-000000: item not found: ts-000000",
    );
    expect(await refusal(["cancel", kept, first])).toBe(
      `${first}: cannot cancel an item that is canceled; run tasks open ${first}, then tasks cancel ${first}`,
    );
    expect(await run(["show", kept])).toContain("Status:      open");
  });

  test("cancel reads leading ids as the list and the words after them as the reason", async () => {
    const first = await created("Bulk one", "-p", "d");
    const second = await created("Bulk two", "-p", "d");
    await run(["cancel", first, second]);
    expect(await run(["show", first])).toContain("Status:      canceled");
    expect(await run(["show", second])).toContain("Status:      canceled");

    const single = await created("Single", "-p", "d");
    expect(await run(["cancel", single, "went", "elsewhere"])).toBe(
      `Canceled ${single}: went elsewhere`,
    );

    const third = await created("Bulk three", "-p", "d");
    const fourth = await created("Bulk four", "-p", "d");
    expect(await run(["cancel", third, fourth, "duplicate", "of", first])).toBe(
      `Canceled ${third}: duplicate of ${first}\nCanceled ${fourth}: duplicate of ${first}`,
    );
  });
});

describe("tasks text commands", () => {
  const { run, refusal, created } = cli();

  test("desc, append, edit and log change the text, and - reads stdin", async () => {
    const id = await created("Words", "-p", "e", "-d", "first");
    await run(["append", id, "second"]);
    expect(await run(["show", id])).toContain("first\nsecond");
    await run(["desc", id, "-"], "replaced\nover two lines\n");
    expect(await run(["show", id])).toContain("replaced\nover two lines");
    await run(["edit", id, "--title", "New title", "--dod", "-"], "check it");
    const shown = await run(["show", id]);
    expect(shown).toContain("Title:       New title");
    expect(shown).toContain("check it");
    await run(["log", id, "-"], "a result");
    expect(await run(["show", id])).toContain("a result");
    await run(["edit", id, "--dod", ""]);
    expect(await run(["show", id])).not.toContain("Definition of Done");
    expect(await refusal(["edit", id])).toContain("nothing to edit");
  });
});

describe("tasks log and append refuse a blank message", () => {
  const { runtime, run, refusal, created, runCommand } = cli();

  test("a blank argument or empty standard input stores nothing and names the stdin form", async () => {
    const id = await created("Blank", "-p", "d");
    const before = await run(["show", id]);
    expect(await refusal(["log", id, "   "])).toBe(
      `${id}: empty message: pass the text, or read it from standard input: tasks log ${id} - <<'EOF'`,
    );
    expect(await refusal(["append", id, " "])).toBe(
      `${id}: empty message: pass the text, or read it from standard input: tasks append ${id} - <<'EOF'`,
    );
    const emptyStdin = await runtime.runPromise(
      runCommand(["log", id, "-"], "\n").pipe(
        Effect.flip,
        Effect.map((error) => ("detail" in error ? error.detail : String(error))),
      ),
    );
    expect(emptyStdin).toContain("empty message");
    expect(await run(["show", id])).toBe(before);
  });
});

describe("tasks labels, priority and parent", () => {
  const { run, refusal, created } = cli();

  test("label and unlabel change the list; priority and parent change the task", async () => {
    const epic = await created("Group", "-p", "f", "-e");
    const id = await created("Tagged", "-p", "f");
    await run(["label", id, "bug"]);
    expect(await run(["list", "-p", "f", "-l", "bug"])).toContain(id);
    await run(["unlabel", id, "bug"]);
    expect(await run(["list", "-p", "f", "-l", "bug"])).toBe("No items");
    expect(await refusal(["unlabel", id, "bug"])).toContain("does not have label");
    await run(["priority", id, "3"]);
    await run(["parent", id, epic]);
    const shown = await run(["show", id]);
    expect(shown).toContain("Priority:    3");
    expect(shown).toContain(`Parent:      ${epic}`);
    expect(await refusal(["parent", id, id])).toContain("parent must be an epic");
  });
});

describe("tasks dependencies", () => {
  const { run, refusal, created } = cli();

  test("blocks holds a task back, shows both ways, and draws in the graph", async () => {
    const first = await created("First", "-p", "g");
    const second = await created("Second", "-p", "g");
    await run(["blocks", first, second]);
    expect(await run(["ready", "-p", "g"])).not.toContain(second);
    expect(await run(["show", second])).toContain(`Dependencies:\n  - ${first}`);
    expect(await run(["show", first])).toContain(`Blocks:\n  - ${second}`);
    const graph = await run(["graph", "-p", "g"]);
    expect(graph).toContain("flowchart");
    expect(graph).toContain(`${first} open - First`);
    await run(["start", first]);
    await run(["done", first]);
    expect(await run(["ready", "-p", "g"])).toContain(second);
    await run(["unblocks", first, second]);
    expect(await run(["show", second])).not.toContain("Dependencies");
  });

  test("an edge that makes a cycle is refused in one line", async () => {
    const one = await created("One", "-p", "h");
    const two = await created("Two", "-p", "h");
    const three = await created("Three", "-p", "h");
    await run(["blocks", one, two]);
    await run(["blocks", two, three]);
    const message = await refusal(["blocks", three, one]);
    expect(message).toContain("that makes a cycle");
    expect(message).not.toContain("\n");
    expect(await refusal(["blocks", one, one])).toContain("that makes a cycle");
  });
});

describe("tasks status and prime", () => {
  const { run, created } = cli();

  test("status counts tasks by status, and prime prints the workflow", async () => {
    await created("Counted", "-p", "i");
    expect(await run(["status", "-p", "i"])).toContain("Tasks: 1 (open 1)");
    expect(await run(["prime"])).toContain("tasks ready");
  });
});

describe("a store that does not exist yet", () => {
  const { run, created } = cli();

  test("add makes it and the task shows", async () => {
    const id = await created("First task", "-p", "fresh");
    expect(await run(["ready", "-p", "fresh"])).toContain(id);
  });
});

describe("tasks CLI shape", () => {
  const { run, refusal, created } = cli();

  test("add prints the bare id, so $(tasks add ...) holds it", async () => {
    const printed = await run(["add", "Scripted", "-p", "j"]);
    expect(printed).toMatch(/^ts-[0-9a-f]{6}$/);
    expect(await run(["add", "Group", "-p", "j", "-e"])).toMatch(/^ep-[0-9a-f]{6}$/);
  });

  test("-p works before the subcommand as well as after it", async () => {
    const id = await created("Scoped", "-p", "k");
    expect(await run(["-p", "k", "list"])).toContain(id);
    expect(await run(["-p", "k", "ready"])).toContain(id);
    expect(await run(["list", "-p", "other"])).toBe("No items");
    const viaRoot = await run(["-p", "k", "add", "Later"]);
    expect(await run(["show", viaRoot])).toContain("Project:     k");
    expect(await refusal(["add", "No project"])).toBe("add: project is required (-p)");
  });

  test("add reads --desc and --dod from stdin, and --blocks makes the new task a prerequisite", async () => {
    const waiting = await created("Waiting", "-p", "l");
    const id = await created("Needed first", "-p", "l", "--desc", "-", "--blocks", waiting);
    expect(await run(["ready", "-p", "l"])).not.toContain(waiting);
    expect(await run(["show", waiting])).toContain(`Dependencies:\n  - ${id}`);
    expect(await refusal(["add", "x", "-p", "l", "--blocks", "ts-000000"])).toContain(
      "item not found",
    );
    const piped = await run(["add", "Piped", "-p", "l", "-d", "-"], "from stdin\n");
    expect(await run(["show", piped])).toContain("from stdin");
    expect(await refusal(["add", "Both", "-p", "l", "-d", "-", "--dod", "-"])).toContain(
      "cannot both read standard input",
    );
    expect(await refusal(["edit", piped, "--description", "-", "--dod", "-"])).toContain(
      "cannot both read standard input",
    );
  });

  test("list and ready print JSON with stable field names", async () => {
    const epic = await created("Parent", "-p", "m", "-e");
    const child = await created("Child", "-p", "m", "--parent", epic, "-l", "bug");
    const listed = JSON.parse(await run(["list", "-p", "m", "--parent", epic, "--json"]));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: child,
      type: "task",
      status: "open",
      parent: epic,
      labels: ["bug"],
    });
    expect(listed[0]).toHaveProperty("last_activity_at");
    expect(
      JSON.parse(await run(["ready", "-p", "m", "--json"])).map((x: { id: string }) => x.id),
    ).toContain(child);
    expect(JSON.parse(await run(["list", "-p", "m", "--type", "epic", "--json"]))).toHaveLength(1);
  });

  test("status lists open questions and counts what is ready", async () => {
    const question = await created("Which way?", "-p", "n", "-l", "question");
    const shown = await run(["status", "-p", "n"]);
    expect(shown).toContain("Questions (open decisions):");
    expect(shown).toContain(question);
    expect(shown).not.toContain("Ready");
  });
});

console.error("REG");
describe("tasks start, done and cancel label the hc terminal", () => {
  const { run, created } = cli();
  const bin = mkdtempSync(join(tmpdir(), "tasks-hc-"));
  const calls = join(bin, "calls");
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  /** Runs `body` with a fake `hc` first on PATH that appends its arguments to `calls`. */
  const withFakeHc = async (
    script: string,
    terminal: string | undefined,
    body: () => Promise<void>,
  ) => {
    const savedPath = process.env["PATH"];
    await Bun.write(join(bin, "hc"), `#!/bin/sh\necho "$@" >> '${calls}'\n${script}\n`);
    chmodSync(join(bin, "hc"), 0o755);
    rmSync(calls, { force: true });
    process.env["PATH"] = `${bin}:${savedPath}`;
    terminalId = terminal;
    try {
      await body();
    } finally {
      process.env["PATH"] = savedPath;
      terminalId = undefined;
    }
  };
  const recorded = async () =>
    (await Bun.file(calls).exists()) ? (await Bun.file(calls).text()).trim().split("\n") : [];

  test("start sets task and project; done and cancel remove task", async () => {
    const a = await created("Label a", "-p", "proj");
    const b = await created("Label b", "-p", "proj");
    await withFakeHc("", "t7", async () => {
      await run(["start", a]);
      await run(["done", a]);
      await run(["start", b]);
      await run(["cancel", b]);
      expect(await recorded()).toEqual([
        `label t7 task=${a} project=proj`,
        "label t7 task=",
        `label t7 task=${b} project=proj`,
        "label t7 task=",
      ]);
    });
  });

  test("open, propose and draft leave the terminal label alone", async () => {
    const id = await created("Label e", "-p", "proj");
    await withFakeHc("", "t7", async () => {
      await run(["propose", id]);
      await run(["open", id]);
      await run(["draft", id]);
      expect(await recorded()).toEqual([]);
    });
  });

  test("a failing hc does not fail the status change", async () => {
    const id = await created("Label c", "-p", "proj");
    await withFakeHc("exit 3", "t7", async () => {
      expect(await run(["start", id])).toBe(`Started ${id}`);
      expect(await recorded()).toEqual([`label t7 task=${id} project=proj`]);
      expect(await run(["show", id])).toContain("Status:      in_progress");
    });
  });

  test("outside hc, start prints as before and runs no hc", async () => {
    const id = await created("Label d", "-p", "proj");
    await withFakeHc("", undefined, async () => {
      expect(await run(["start", id])).toBe(`Started ${id}`);
      expect(await recorded()).toEqual([]);
    });
  });
});
