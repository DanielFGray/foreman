import { describe, expect, test } from "bun:test";
import { foremanPlugin, type Answer, type Context } from "./plugin.ts";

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
  test("registers nothing in a session no foreman launch named a task for", async () => {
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
