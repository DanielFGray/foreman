import { describe, expect, test } from "@effect/vitest";
import { diagnosticIntent } from "../records.ts";
import { authoredOn } from "../task-fixture.ts";
import { task } from "./test-fixtures.ts";

describe("diagnostic intervention", () => {
  test("derives its durable intent from the task label", () => {
    expect(diagnosticIntent(authoredOn(task("ts-1", ["diagnosing:diagnose"]), "opencode"))).toBe(
      "diagnose",
    );
    expect(diagnosticIntent(task("ts-2", ["diagnosing:review"]))).toBe("review");
    expect(diagnosticIntent(authoredOn(task("ts-3", []), "opencode"))).toBeUndefined();
  });
});
