import { afterAll, describe, expect, it, layer } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { ConfigProvider, Effect, Layer, Stdio, Stream } from "effect";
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
 * The CLI's services for a describe block: the store and the platform, built
 * once for the block. Standard input is a per-call layer, since only the call
 * that reads it needs the fake.
 */
const cliServices = Layer.mergeAll(BunServices.layer, Runs.layerAt(scratch.file));

// The blocks below set `excludeTestServices`: the CLI prints through Effect's
// Console, and `printed` captures console.log, which only the live Console writes to.

/** Runs one command. Its printed lines come back joined by newlines. */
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

/** Captures what `use` prints with console.log, and restores console.log after it. */
const printed = <A, E, R>(use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const original = console.log;
        console.log = (...parts: Array<unknown>) => void lines.push(parts.join(" "));
        return original;
      }),
      () => use,
      (original) => Effect.sync(() => (console.log = original)),
    );
    return lines.join("\n");
  });

/** What a command prints. */
const run = (args: ReadonlyArray<string>, stdin?: string) => printed(runCommand(args, stdin));

/** The one-line message of the error a refused command fails with. */
const refusal = (args: ReadonlyArray<string>) =>
  runCommand(args).pipe(
    Effect.flip,
    Effect.map((error) =>
      "detail" in error ? `${String(error.id)}: ${error.detail}` : String(error),
    ),
  );

/** The id a command printed: the first task or epic id in its output. */
const idOf = (out: string) => /\b(?:ts|ep)-[0-9a-f]{6}\b/.exec(out)![0];

const created = (...args: ReadonlyArray<string>) => run(["add", ...args]).pipe(Effect.map(idOf));

layer(cliServices, { excludeTestServices: true })("tasks add, show, list and ready", (it) => {
  it.effect("a new task shows with its fields and is listed and ready", () =>
    Effect.gen(function* () {
      const id = yield* created(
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
      const shown = yield* run(["show", id]);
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
      expect((yield* run(["list", "-p", "a"])).split(/\s+/).join(" ")).toBe(
        `${id} open 1 a [bug] [urgent] Write it`,
      );
      expect(yield* run(["ready", "-p", "a"])).toContain(id);
      expect(yield* run(["list", "-p", "a", "-l", "bug", "-l", "nope"])).toBe("No items");
    }),
  );

  it.effect("a proposal and a question are not ready; an epic's child shows its parent", () =>
    Effect.gen(function* () {
      const proposal = yield* created("Idea", "-p", "b", "--status", "proposed");
      const question = yield* created("Which?", "-p", "b", "-l", "question");
      const epic = yield* created("Big", "-p", "b", "-e");
      const child = yield* created("Part", "-p", "b", "--parent", epic);
      const ready = yield* run(["ready", "-p", "b"]);
      expect(ready).toContain(child);
      expect(ready).not.toContain(proposal);
      expect(ready).not.toContain(question);
      expect(yield* run(["show", child])).toContain(`Parent:      ${epic}`);
    }),
  );

  it.effect("show --json prints one object with the children, dependencies and log", () =>
    Effect.gen(function* () {
      const epic = yield* created("Whole", "-p", "c", "-e", "-d", "the plan");
      const first = yield* created("First", "-p", "c", "--parent", epic);
      const second = yield* created("Second", "-p", "c", "--parent", epic);
      yield* run(["blocks", first, second]);
      yield* run(["log", second, "began"]);
      const shownEpic = JSON.parse(yield* run(["show", epic, "--json"]));
      expect(shownEpic).toMatchObject({ id: epic, description: "the plan", type: "epic" });
      expect([...shownEpic.children].sort()).toEqual([first, second].sort());
      const shown = JSON.parse(yield* run(["show", second, "--json"]));
      expect(shown).toMatchObject({
        parent: epic,
        dependencies: [first],
        dependents: [],
        children: [],
      });
      expect(shown.logs.map((log: { message: string }) => log.message)).toEqual(["began"]);
    }),
  );

  it.effect("show prints a task's agent runs with their rung, exit and commit", () =>
    Effect.gen(function* () {
      const task = yield* created("Worked", "-p", "c");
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
      const shown = JSON.parse(yield* run(["show", task, "--json"]));
      expect(shown.runs).toMatchObject([
        { role: "author", rung: "cheap", ending: "done", commit: "0123456789abcdef", open: true },
      ]);
      expect(yield* run(["show", task])).toContain("author cheap open 01234567");
    }),
  );

  it.effect("a bad parent or priority is refused in one line", () =>
    Effect.gen(function* () {
      const task = yield* created("Plain", "-p", "c");
      expect(yield* refusal(["add", "x", "-p", "c", "--parent", task])).toContain(
        "parent must be an epic",
      );
      expect(yield* refusal(["add", "x", "-p", "c", "--priority", "7"])).toContain(
        "invalid priority 7",
      );
    }),
  );
});

layer(cliServices, { excludeTestServices: true })("tasks status changes", (it) => {
  it.effect("start and done follow the task machine, and start takes done work again", () =>
    Effect.gen(function* () {
      const id = yield* created("Flow", "-p", "d");
      expect(yield* run(["start", id])).toBe(`Started ${id}`);
      expect(yield* run(["show", id])).toContain("Status:      in_progress");
      yield* run(["done", id]);
      expect(yield* run(["list", "-p", "d", "--status", "done"])).toContain(id);
      expect(yield* run(["start", id])).toBe(`Started ${id}`);
      expect(yield* run(["show", id])).toContain("Status:      in_progress");
      yield* run(["open", id]);
      expect(yield* run(["list", "-p", "d", "--status", "open"])).toContain(id);
    }),
  );

  it.effect("a refused move names the status and the command", () =>
    Effect.gen(function* () {
      const id = yield* created("Stuck", "-p", "d");
      yield* run(["start", id]);
      expect(yield* refusal(["start", id])).toBe(
        `${id}: cannot start an item that is in_progress; run tasks open ${id}, then tasks start ${id}`,
      );
      expect(yield* refusal(["start", "ts-000000"])).toBe("ts-000000: item not found: ts-000000");
    }),
  );

  it.effect("propose, draft and cancel move an open task, and cancel logs its reason", () =>
    Effect.gen(function* () {
      const id = yield* created("Maybe", "-p", "d");
      yield* run(["propose", id]);
      expect(yield* run(["show", id])).toContain("Status:      proposed");
      yield* run(["draft", id]);
      expect(yield* run(["show", id])).toContain("Status:      draft");
      yield* run(["cancel", id, "no", "longer", "needed"]);
      const shown = yield* run(["show", id]);
      expect(shown).toContain("Status:      canceled");
      expect(shown).toContain("Canceled: no longer needed");
    }),
  );

  it.effect("cancel takes many ids, logs the flag's reason on each, and applies all or none", () =>
    Effect.gen(function* () {
      const first = yield* created("Dup one", "-p", "d");
      const second = yield* created("Dup two", "-p", "d");
      expect(yield* run(["cancel", first, second, "--reason", "superseded"])).toBe(
        `Canceled ${first}: superseded\nCanceled ${second}: superseded`,
      );
      expect(yield* run(["show", first])).toContain("Canceled: superseded");
      expect(yield* run(["show", second])).toContain("Status:      canceled");

      const kept = yield* created("Kept", "-p", "d");
      expect(yield* refusal(["cancel", kept, "ts-000000"])).toBe(
        "ts-000000: item not found: ts-000000",
      );
      expect(yield* refusal(["cancel", kept, first])).toBe(
        `${first}: cannot cancel an item that is canceled; run tasks open ${first}, then tasks cancel ${first}`,
      );
      expect(yield* run(["show", kept])).toContain("Status:      open");
    }),
  );

  it.effect("cancel reads leading ids as the list and the words after them as the reason", () =>
    Effect.gen(function* () {
      const first = yield* created("Bulk one", "-p", "d");
      const second = yield* created("Bulk two", "-p", "d");
      yield* run(["cancel", first, second]);
      expect(yield* run(["show", first])).toContain("Status:      canceled");
      expect(yield* run(["show", second])).toContain("Status:      canceled");

      const single = yield* created("Single", "-p", "d");
      expect(yield* run(["cancel", single, "went", "elsewhere"])).toBe(
        `Canceled ${single}: went elsewhere`,
      );

      const third = yield* created("Bulk three", "-p", "d");
      const fourth = yield* created("Bulk four", "-p", "d");
      expect(yield* run(["cancel", third, fourth, "duplicate", "of", first])).toBe(
        `Canceled ${third}: duplicate of ${first}\nCanceled ${fourth}: duplicate of ${first}`,
      );
    }),
  );
});

layer(cliServices, { excludeTestServices: true })("tasks text commands", (it) => {
  it.effect("desc, append, edit and log change the text, and - reads stdin", () =>
    Effect.gen(function* () {
      const id = yield* created("Words", "-p", "e", "-d", "first");
      yield* run(["append", id, "second"]);
      expect(yield* run(["show", id])).toContain("first\nsecond");
      yield* run(["desc", id, "-"], "replaced\nover two lines\n");
      expect(yield* run(["show", id])).toContain("replaced\nover two lines");
      yield* run(["edit", id, "--title", "New title", "--dod", "-"], "check it");
      const shown = yield* run(["show", id]);
      expect(shown).toContain("Title:       New title");
      expect(shown).toContain("check it");
      yield* run(["log", id, "-"], "a result");
      expect(yield* run(["show", id])).toContain("a result");
      yield* run(["edit", id, "--dod", ""]);
      expect(yield* run(["show", id])).not.toContain("Definition of Done");
      expect(yield* refusal(["edit", id])).toContain("nothing to edit");
    }),
  );
});

layer(cliServices, { excludeTestServices: true })(
  "tasks log and append refuse a blank message",
  (it) => {
    it.effect(
      "a blank argument or empty standard input stores nothing and names the stdin form",
      () =>
        Effect.gen(function* () {
          const id = yield* created("Blank", "-p", "d");
          const before = yield* run(["show", id]);
          expect(yield* refusal(["log", id, "   "])).toBe(
            `${id}: empty message: pass the text, or read it from standard input: tasks log ${id} - <<'EOF'`,
          );
          expect(yield* refusal(["append", id, " "])).toBe(
            `${id}: empty message: pass the text, or read it from standard input: tasks append ${id} - <<'EOF'`,
          );
          const emptyStdin = yield* runCommand(["log", id, "-"], "\n").pipe(
            Effect.flip,
            Effect.map((error) => ("detail" in error ? error.detail : String(error))),
          );
          expect(emptyStdin).toContain("empty message");
          expect(yield* run(["show", id])).toBe(before);
        }),
    );
  },
);

layer(cliServices, { excludeTestServices: true })("tasks labels, priority and parent", (it) => {
  it.effect("label and unlabel change the list; priority and parent change the task", () =>
    Effect.gen(function* () {
      const epic = yield* created("Group", "-p", "f", "-e");
      const id = yield* created("Tagged", "-p", "f");
      yield* run(["label", id, "bug"]);
      expect(yield* run(["list", "-p", "f", "-l", "bug"])).toContain(id);
      yield* run(["unlabel", id, "bug"]);
      expect(yield* run(["list", "-p", "f", "-l", "bug"])).toBe("No items");
      expect(yield* refusal(["unlabel", id, "bug"])).toContain("does not have label");
      yield* run(["priority", id, "3"]);
      yield* run(["parent", id, epic]);
      const shown = yield* run(["show", id]);
      expect(shown).toContain("Priority:    3");
      expect(shown).toContain(`Parent:      ${epic}`);
      expect(yield* refusal(["parent", id, id])).toContain("parent must be an epic");
    }),
  );
});

layer(cliServices, { excludeTestServices: true })("tasks dependencies", (it) => {
  it.effect("blocks holds a task back, shows both ways, and draws in the graph", () =>
    Effect.gen(function* () {
      const first = yield* created("First", "-p", "g");
      const second = yield* created("Second", "-p", "g");
      yield* run(["blocks", first, second]);
      expect(yield* run(["ready", "-p", "g"])).not.toContain(second);
      expect(yield* run(["show", second])).toContain(`Dependencies:\n  - ${first}`);
      expect(yield* run(["show", first])).toContain(`Blocks:\n  - ${second}`);
      const graph = yield* run(["graph", "-p", "g"]);
      expect(graph).toContain("flowchart");
      expect(graph).toContain(`${first} open - First`);
      yield* run(["start", first]);
      yield* run(["done", first]);
      expect(yield* run(["ready", "-p", "g"])).toContain(second);
      yield* run(["unblocks", first, second]);
      expect(yield* run(["show", second])).not.toContain("Dependencies");
    }),
  );

  it.effect("an edge that makes a cycle is refused in one line", () =>
    Effect.gen(function* () {
      const one = yield* created("One", "-p", "h");
      const two = yield* created("Two", "-p", "h");
      const three = yield* created("Three", "-p", "h");
      yield* run(["blocks", one, two]);
      yield* run(["blocks", two, three]);
      const message = yield* refusal(["blocks", three, one]);
      expect(message).toContain("that makes a cycle");
      expect(message).not.toContain("\n");
      expect(yield* refusal(["blocks", one, one])).toContain("that makes a cycle");
    }),
  );

  it.effect("a canceled question takes no new edge; a canceled task does", () =>
    Effect.gen(function* () {
      const question = yield* created("Which one?", "-p", "q", "-l", "question");
      const plain = yield* created("Plain", "-p", "q");
      const waiter = yield* created("Waiter", "-p", "q");
      yield* run(["cancel", question]);
      yield* run(["cancel", plain]);
      expect(yield* refusal(["blocks", question, waiter])).toContain("is a canceled question");
      expect(yield* run(["show", waiter])).not.toContain("Dependencies");
      yield* run(["blocks", plain, waiter]);
      expect(yield* run(["show", waiter])).toContain(`Dependencies:\n  - ${plain}`);
    }),
  );
});

layer(cliServices, { excludeTestServices: true })("tasks status and prime", (it) => {
  it.effect("status counts tasks by status, and prime prints the workflow", () =>
    Effect.gen(function* () {
      yield* created("Counted", "-p", "i");
      expect(yield* run(["status", "-p", "i"])).toContain("Tasks: 1 (open 1)");
      expect(yield* run(["prime"])).toContain("tasks ready");
    }),
  );
});

layer(cliServices, { excludeTestServices: true })("a store that does not exist yet", (it) => {
  it.effect("add makes it and the task shows", () =>
    Effect.gen(function* () {
      const id = yield* created("First task", "-p", "fresh");
      expect(yield* run(["ready", "-p", "fresh"])).toContain(id);
    }),
  );
});

layer(cliServices, { excludeTestServices: true })("tasks CLI shape", (it) => {
  it.effect("add prints the bare id, so $(tasks add ...) holds it", () =>
    Effect.gen(function* () {
      const printedId = yield* run(["add", "Scripted", "-p", "j"]);
      expect(printedId).toMatch(/^ts-[0-9a-f]{6}$/);
      expect(yield* run(["add", "Group", "-p", "j", "-e"])).toMatch(/^ep-[0-9a-f]{6}$/);
    }),
  );

  it.effect("-p works before the subcommand as well as after it", () =>
    Effect.gen(function* () {
      const id = yield* created("Scoped", "-p", "k");
      expect(yield* run(["-p", "k", "list"])).toContain(id);
      expect(yield* run(["-p", "k", "ready"])).toContain(id);
      expect(yield* run(["list", "-p", "other"])).toBe("No items");
      const viaRoot = yield* run(["-p", "k", "add", "Later"]);
      expect(yield* run(["show", viaRoot])).toContain("Project:     k");
      expect(yield* refusal(["add", "No project"])).toBe("add: project is required (-p)");
    }),
  );

  it.effect(
    "add reads --desc and --dod from stdin, and --blocks makes the new task a prerequisite",
    () =>
      Effect.gen(function* () {
        const waiting = yield* created("Waiting", "-p", "l");
        // `--desc -` reads standard input, so the call supplies it: an unsupplied
        // standard input is the test process's own, which may never close.
        const id = idOf(
          yield* run(
            ["add", "Needed first", "-p", "l", "--desc", "-", "--blocks", waiting],
            "the description\n",
          ),
        );
        expect(yield* run(["ready", "-p", "l"])).not.toContain(waiting);
        expect(yield* run(["show", waiting])).toContain(`Dependencies:\n  - ${id}`);
        expect(yield* refusal(["add", "x", "-p", "l", "--blocks", "ts-000000"])).toContain(
          "item not found",
        );
        const piped = yield* run(["add", "Piped", "-p", "l", "-d", "-"], "from stdin\n");
        expect(yield* run(["show", piped])).toContain("from stdin");
        expect(yield* refusal(["add", "Both", "-p", "l", "-d", "-", "--dod", "-"])).toContain(
          "cannot both read standard input",
        );
        expect(yield* refusal(["edit", piped, "--description", "-", "--dod", "-"])).toContain(
          "cannot both read standard input",
        );
      }),
  );

  it.effect("list and ready print JSON with stable field names", () =>
    Effect.gen(function* () {
      const epic = yield* created("Parent", "-p", "m", "-e");
      const child = yield* created("Child", "-p", "m", "--parent", epic, "-l", "bug");
      const listed = JSON.parse(yield* run(["list", "-p", "m", "--parent", epic, "--json"]));
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        id: child,
        type: "task",
        status: "open",
        parent: epic,
        labels: ["bug"],
      });
      expect(listed[0]).toHaveProperty("last_activity_at");
      const ready = JSON.parse(yield* run(["ready", "-p", "m", "--json"]));
      expect(ready.map((x: { id: string }) => x.id)).toContain(child);
      expect(JSON.parse(yield* run(["list", "-p", "m", "--type", "epic", "--json"]))).toHaveLength(
        1,
      );
    }),
  );

  it.effect("status lists open questions and counts what is ready", () =>
    Effect.gen(function* () {
      const question = yield* created("Which way?", "-p", "n", "-l", "question");
      const shown = yield* run(["status", "-p", "n"]);
      expect(shown).toContain("Questions (open decisions):");
      expect(shown).toContain(question);
      expect(shown).not.toContain("Ready");
    }),
  );
});

/**
 * Runs `body` with a fake `hc` first on PATH that appends its arguments to
 * `calls`, and with the terminal id set to `terminal`. Both are restored after.
 */
const withFakeHc = <A, E, R>(
  bin: string,
  script: string,
  terminal: string | undefined,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const savedPath = process.env["PATH"];
      await Bun.write(
        join(bin, "hc"),
        `#!/bin/sh\necho "$@" >> '${join(bin, "calls")}'\n${script}\n`,
      );
      chmodSync(join(bin, "hc"), 0o755);
      rmSync(join(bin, "calls"), { force: true });
      process.env["PATH"] = `${bin}:${savedPath}`;
      terminalId = terminal;
      return savedPath;
    }),
    () => body,
    (savedPath) =>
      Effect.sync(() => {
        process.env["PATH"] = savedPath;
        terminalId = undefined;
      }),
  );

layer(cliServices, { excludeTestServices: true })(
  "tasks start, done and cancel label the hc terminal",
  (it) => {
    const bin = mkdtempSync(join(tmpdir(), "tasks-hc-"));
    afterAll(() => rmSync(bin, { recursive: true, force: true }));

    /** The lines the fake `hc` recorded, in call order. */
    const recorded = Effect.promise(async () =>
      (await Bun.file(join(bin, "calls")).exists())
        ? (await Bun.file(join(bin, "calls")).text()).trim().split("\n")
        : [],
    );

    it.effect("start sets task and project; done and cancel remove task", () =>
      Effect.gen(function* () {
        const a = yield* created("Label a", "-p", "proj");
        const b = yield* created("Label b", "-p", "proj");
        yield* withFakeHc(
          bin,
          "",
          "t7",
          Effect.gen(function* () {
            yield* run(["start", a]);
            yield* run(["done", a]);
            yield* run(["start", b]);
            yield* run(["cancel", b]);
            expect(yield* recorded).toEqual([
              `label t7 task=${a} project=proj`,
              "label t7 task=",
              `label t7 task=${b} project=proj`,
              "label t7 task=",
            ]);
          }),
        );
      }),
    );

    it.effect("open, propose and draft leave the terminal label alone", () =>
      Effect.gen(function* () {
        const id = yield* created("Label e", "-p", "proj");
        yield* withFakeHc(
          bin,
          "",
          "t7",
          Effect.gen(function* () {
            yield* run(["propose", id]);
            yield* run(["open", id]);
            yield* run(["draft", id]);
            expect(yield* recorded).toEqual([]);
          }),
        );
      }),
    );

    it.effect("a failing hc does not fail the status change", () =>
      Effect.gen(function* () {
        const id = yield* created("Label c", "-p", "proj");
        yield* withFakeHc(
          bin,
          "exit 3",
          "t7",
          Effect.gen(function* () {
            expect(yield* run(["start", id])).toBe(`Started ${id}`);
            expect(yield* recorded).toEqual([`label t7 task=${id} project=proj`]);
            expect(yield* run(["show", id])).toContain("Status:      in_progress");
          }),
        );
      }),
    );

    it.effect("outside hc, start prints as before and runs no hc", () =>
      Effect.gen(function* () {
        const id = yield* created("Label d", "-p", "proj");
        yield* withFakeHc(
          bin,
          "",
          undefined,
          Effect.gen(function* () {
            expect(yield* run(["start", id])).toBe(`Started ${id}`);
            expect(yield* recorded).toEqual([]);
          }),
        );
      }),
    );
  },
);
