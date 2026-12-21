import { describe, expect, test } from "@effect/vitest";
import { reportTurn } from "./claude-turn-hook.ts";

describe("reportTurn", () => {
  test("does nothing outside a foreman worker", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    await reportTurn("ended", {}, async (argv) => {
      calls.push(argv);
      return 0;
    });
    expect(calls).toEqual([]);
  });

  test("calls foreman turn with state and task inside a worker", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    await reportTurn(
      "ended",
      { FOREMAN_TASK: "ts-1" },
      async (argv) => {
        calls.push(argv);
        return 0;
      },
      "/foreman/main.ts",
    );
    await reportTurn(
      "started",
      { FOREMAN_TASK: "ts-1" },
      async (argv) => {
        calls.push(argv);
        return 0;
      },
      "/foreman/main.ts",
    );
    expect(calls).toEqual([
      [process.execPath, "/foreman/main.ts", "turn", "ended", "ts-1"],
      [process.execPath, "/foreman/main.ts", "turn", "started", "ts-1"],
    ]);
  });

  test("reports a failed turn as an ended turn and an error in the task log", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    await reportTurn(
      "failed",
      { FOREMAN_TASK: "ts-1" },
      async (argv) => {
        calls.push(argv);
        return 0;
      },
      "/foreman/main.ts",
    );
    expect(calls.map((argv) => argv.slice(2, 5))).toEqual([
      ["turn", "ended", "ts-1"],
      ["log", "ts-1", "Claude Code's turn ended on an API error (StopFailure hook)"],
    ]);
  });

  test("swallows a failed foreman invocation so the hook never breaks a turn", async () => {
    await expect(
      reportTurn("ended", { FOREMAN_TASK: "ts-1" }, async () => {
        throw new Error("boom");
      }),
    ).resolves.toBeUndefined();
  });
});
