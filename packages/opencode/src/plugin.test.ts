import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foremanPlugin, type Answer, type Context, type ToolCall } from "./plugin.ts";

/** opencode's payload for a session whose execution failed with this error. */
const failed = (type: string, message: string) => ({
  type: "session.execution.failed",
  data: { sessionID: "ses_1", error: { type, message, status: 429 } },
});

/**
 * Sets the plugin up over these events and waits for it to read them all.
 * Answers the `foreman` commands it ran, what it complained, and whether it
 * subscribed at all.
 */
const runOver = async (
  env: Record<string, string>,
  events: ReadonlyArray<{ readonly type: string; readonly data?: unknown }>,
  answer: Answer = { ok: true },
) => {
  const ran: Array<ReadonlyArray<string>> = [];
  const complaints: Array<string> = [];
  let subscribed = false;
  let drained = Promise.resolve();
  const context: Context = {
    session: { get: async () => ({ location: { directory: "/work" } }) },
    permission: { assert: async () => {} },
    tool: { hook: () => undefined },
    event: {
      subscribe: () => {
        subscribed = true;
        const done = Promise.withResolvers<void>();
        drained = done.promise;
        return (async function* () {
          yield* events;
          done.resolve();
        })();
      },
    },
  };
  const plugin = foremanPlugin(
    env,
    async (args) => {
      ran.push(args);
      return answer;
    },
    (line) => complaints.push(line),
  );
  await plugin.setup(context);
  await drained;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { ran, complaints, subscribed };
};

describe("the foreman plugin", () => {
  test("reports nothing in a session no foreman launch named a task for", async () => {
    const { subscribed, ran } = await runOver({}, [failed("provider.free-limit", "spent")]);
    expect(subscribed).toBe(false);
    expect(ran).toEqual([]);
  });

  test("reports a session that failed on its account's usage limit as a wall", async () => {
    const { ran } = await runOver({ FOREMAN_TASK: "ts-1" }, [
      failed("provider.free-limit", "Free usage limit reached"),
    ]);
    expect(ran).toEqual([["wall", "ts-1", "provider.free-limit: Free usage limit reached"]]);
  });

  test("reports nothing for a throttle opencode retries, or any other failure", async () => {
    const { ran } = await runOver({ FOREMAN_TASK: "ts-1" }, [
      failed("provider.rate-limit", "slow down"),
      failed("provider.auth", "bad key"),
      { type: "session.execution.failed", data: { sessionID: "ses_1" } },
    ]);
    expect(ran).toEqual([]);
  });

  test("says so when foreman refuses the report", async () => {
    const { complaints } = await runOver(
      { FOREMAN_TASK: "ts-1" },
      [failed("provider.go-limit", "Go limit reached")],
      { ok: false, detail: "ts-1 has no open author run" },
    );
    expect(complaints).toEqual(["foreman wall ts-1 failed: ts-1 has no open author run"]);
  });
});

/**
 * Sets the plugin up and runs its shell hook on one call. Answers the call's
 * input after the hook, or the error the hook rejected it with.
 */
const shellCall = async (
  env: Record<string, string>,
  input: unknown,
  tool = "shell",
  directory = "/build/proj",
  sessionID = "ses_1",
  assert: Context["permission"]["assert"] = async () => {},
) => {
  let before: ((call: ToolCall) => Promise<void>) | undefined;
  const context: Context = {
    // The session's directory; the process's own cwd (this test's) is another one.
    session: {
      get: async ({ sessionID }) => {
        if (sessionID === "ses_gone") throw new Error(`no session ${sessionID}`);
        return { location: { directory } };
      },
    },
    permission: { assert },
    tool: {
      hook: (_name, run) => {
        before = run;
      },
    },
    event: { subscribe: () => (async function* () {})() },
  };
  await foremanPlugin(
    env,
    async () => ({ ok: true }),
    () => {},
  ).setup(context);
  if (before === undefined) return { hooked: false } as const;
  const call: ToolCall = { tool, sessionID, input };
  try {
    await before(call);
    return { hooked: true, input: call.input } as const;
  } catch (error) {
    return { hooked: true, error: (error as Error).message } as const;
  }
};

describe("the shell rules", () => {
  const worker = { FOREMAN_TASK: "ts-1", FOREMAN_CHECKOUT: "/build/proj" };

  test("hold in a session the operator started: heavy runs queue, a push is the operator's call", async () => {
    expect(await shellCall({}, { command: "scripts/verify" })).toEqual({
      hooked: true,
      input: { command: "foreman heavy --label proj-verify -- scripts/verify" },
    });
    expect(await shellCall({}, { command: "git push" })).toEqual({
      hooked: true,
      input: { command: "git push" },
    });
    const filtered = await shellCall({}, { command: "bun test | tail -6" });
    expect(filtered.hooked && "error" in filtered && filtered.error).toContain("tee");
  });

  test("refuse npm in a bun project, found from the directory the call runs in", async () => {
    const project = mkdtempSync(join(tmpdir(), "foreman-plugin-"));
    try {
      writeFileSync(join(project, "bun.lock"), "");
      const answer = await shellCall({}, { command: "npm install" }, "shell", project);
      expect(answer.hooked && "error" in answer && answer.error).toContain("bun and bunx");
      expect(await shellCall({}, { command: "npm install" })).toEqual({
        hooked: true,
        input: { command: "npm install" },
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("judge a call against its session's directory, not the process's cwd", async () => {
    const project = mkdtempSync(join(tmpdir(), "foreman-plugin-"));
    try {
      writeFileSync(join(project, "bun.lock"), "");
      expect(project).not.toBe(process.cwd());
      const answer = await shellCall({}, { command: "npx cowsay hi" }, "shell", project);
      expect(answer.hooked && "error" in answer && answer.error).toContain("bun and bunx");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("fail a call whose session's directory cannot be read", async () => {
    const answer = await shellCall({}, { command: "ls" }, "shell", "/build/proj", "ses_gone");
    expect(answer.hooked && "error" in answer && answer.error).toContain("no session ses_gone");
  });

  test("queue a heavy run through foreman heavy without asking", async () => {
    expect(await shellCall(worker, { command: "scripts/verify", description: "verify" })).toEqual({
      hooked: true,
      input: {
        command: "foreman heavy --label ts-1-verify -- scripts/verify",
        description: "verify",
      },
    });
  });

  test("refuse a push, with the reason the agent reads", async () => {
    const answer = await shellCall(worker, { command: "git push origin HEAD" });
    expect(answer.hooked && "error" in answer && answer.error).toContain("never pushes");
  });

  test("judge the directory the call names, here the operator's checkout", async () => {
    const answer = await shellCall(worker, { command: "git stash", workdir: "." });
    expect(answer.hooked && "error" in answer && answer.error).toContain("operator's checkout");
  });

  test("put a release to the operator, and run it only when they approve", async () => {
    const requests: Array<Parameters<Context["permission"]["assert"]>[0]> = [];
    const approve: Context["permission"]["assert"] = async (request) => {
      requests.push(request);
    };
    expect(
      await shellCall({}, { command: "gh pr create" }, "shell", "/build/proj", "ses_1", approve),
    ).toEqual({
      hooked: true,
      input: { command: "gh pr create" },
    });
    expect(requests).toEqual([
      {
        sessionID: "ses_1",
        action: "release",
        resources: ["gh pr create"],
        metadata: { reason: "gh pr create opens a pull request" },
      },
    ]);
    const decline: Context["permission"]["assert"] = async () => {
      throw new Error("The operator declined");
    };
    const declined = await shellCall(
      {},
      { command: "gh pr create" },
      "shell",
      "/build/proj",
      "ses_1",
      decline,
    );
    expect(declined).toEqual({ hooked: true, error: "The operator declined" });
  });

  test("ask nothing for a command that is no release", async () => {
    const never: Context["permission"]["assert"] = async () => {
      throw new Error("asked");
    };
    expect(
      await shellCall({}, { command: "git status" }, "shell", "/build/proj", "ses_1", never),
    ).toEqual({
      hooked: true,
      input: { command: "git status" },
    });
  });

  test("leave other tools and plain commands alone", async () => {
    expect(await shellCall(worker, { command: "git push" }, "read")).toEqual({
      hooked: true,
      input: { command: "git push" },
    });
    expect(await shellCall(worker, { command: "git status" })).toEqual({
      hooked: true,
      input: { command: "git status" },
    });
  });
});

/** opencode's running totals for one session. */
const usage = (sessionID: string, cost: number, input: number, output: number) => ({
  type: "session.usage.updated",
  data: {
    sessionID,
    cost,
    tokens: { input, output, reasoning: 10, cache: { read: 1000, write: 50 } },
  },
});
const succeeded = (sessionID: string) => ({
  type: "session.execution.succeeded",
  data: { sessionID },
});

describe("the run's usage", () => {
  const worker = { FOREMAN_TASK: "ts-1" };

  test("is reported after each execution as the latest totals of every session, a subagent's included", async () => {
    const { ran } = await runOver(worker, [
      usage("ses_1", 0.1, 100, 20),
      usage("ses_1", 0.2, 300, 40),
      usage("ses_sub", 0.05, 50, 5),
      succeeded("ses_1"),
    ]);
    expect(ran).toEqual([
      [
        "usage",
        "ts-1",
        "--input",
        "350",
        "--output",
        "45",
        "--reasoning",
        "20",
        "--cache-read",
        "2000",
        "--cache-write",
        "100",
        "--cost",
        "0.25",
      ],
    ]);
  });

  test("still counts tokens on a subscription route that reports no cost", async () => {
    const { ran } = await runOver(worker, [usage("ses_1", 0, 100, 20), succeeded("ses_1")]);
    expect(ran[0]?.slice(-4)).toEqual(["--cache-write", "50", "--cost", "0"]);
  });

  test("is reported after a wall too, and not before any usage is known", async () => {
    const { ran } = await runOver(worker, [
      succeeded("ses_1"),
      usage("ses_1", 0, 100, 20),
      failed("provider.free-limit", "Free usage limit reached"),
    ]);
    expect(ran.map((args) => args[0])).toEqual(["wall", "usage"]);
  });
});
