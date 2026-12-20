import { describe, expect, test } from "@effect/vitest";
import { elapsedText } from "./duration.ts";

describe("time in step", () => {
  const started = "2026-12-09T10:00:00.000Z";
  const at = (seconds: number) => Date.parse(started) + seconds * 1000;
  test("reads seconds, minutes, hours and days", () => {
    expect(elapsedText(started, at(45))).toBe("45s");
    expect(elapsedText(started, at(12 * 60 + 5))).toBe("12m");
    expect(elapsedText(started, at(3 * 3600 + 5 * 60))).toBe("3h 5m");
    expect(elapsedText(started, at(2 * 86400 + 4 * 3600))).toBe("2d 4h");
  });
  test("a task with no open run, or a clock behind it, reads plainly", () => {
    expect(elapsedText(null, at(10))).toBe("not started");
    expect(elapsedText(started, at(-5))).toBe("0s");
  });
});
