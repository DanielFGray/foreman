import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import type { RunRecord } from "tasks";
import { runTable } from "./store-commands.ts";

const record = (fields: Partial<RunRecord>): RunRecord => ({
  id: 1,
  wall: Option.none(),
  project: "p",
  task: "ts-1",
  work: "build",
  rung: Option.some("flash"),
  model: Option.none(),
  node: Option.some("author"),
  commit: Option.none(),
  ending: Option.some("committed"),
  outcome: Option.none(),
  rounds: Option.none(),
  notes: Option.none(),
  startedAt: Option.none(),
  closedAt: Option.none(),
  costUsd: Option.none(),
  activeMinutes: Option.none(),
  tokens: Option.none(),
  ...fields,
});

describe("foreman show's run table", () => {
  test("prints each run's tokens and cost, a $0 subscription run included, and a dash where none was reported", () => {
    const [header, paid, subscription, unreported] = runTable([
      record({ id: 1, tokens: Option.some(6650), costUsd: Option.some(0.25) }),
      record({ id: 2, tokens: Option.some(1200), costUsd: Option.some(0) }),
      record({ id: 3 }),
    ]);
    expect(header).toContain("tokens");
    expect(header).toContain("cost");
    expect(paid).toMatch(/6650\s+\$0\.25$/);
    expect(subscription).toMatch(/1200\s+\$0\.00$/);
    expect(unreported).toMatch(/-\s+-$/);
  });
});
