import { describe, expect, test } from "@effect/vitest";
import { failureSignature, firstFailure } from "./schedule-failure.ts";

describe("firstFailure", () => {
  test("reads the runners' failing lines", () => {
    const bun = "(fail) tests/retro.test.ts > parses > a retro\n1 snapshot failed";
    expect(firstFailure(bun)).toBe("tests/retro.test.ts > parses > a retro");
    const go = "ok  \tpkg/http\t0.4s\n--- FAIL: TestServeTimeout (0.00s)";
    expect(firstFailure(go)).toBe("TestServeTimeout");
    const vitest = " ❯ tests/a.test.ts (3 tests | 1 failed)\n   ✕ parses a retro 12ms";
    expect(firstFailure(vitest)).toBe("parses a retro");
    const jest = "● suite › parses a retro";
    expect(firstFailure(jest)).toBe("suite › parses a retro");
    const pytest = "FAILED tests/retro_test.py::test_parses - AssertionError";
    expect(firstFailure(pytest)).toBe("tests/retro_test.py::test_parses");
    const cargo = "test engine::tests::parses ... FAILED";
    expect(firstFailure(cargo)).toBe("test engine::tests::parses");
    const tap = "not ok 12 - a retro parses";
    expect(firstFailure(tap)).toBe("a retro parses");
  });

  test("reads the first failure, not the last", () => {
    const output = "--- FAIL: TestOne (0.00s)\n--- FAIL: TestTwo (0.00s)";
    expect(firstFailure(output)).toBe("TestOne");
  });

  test("strips a duration a runner appends to the name", () => {
    expect(firstFailure("(fail) parses a retro [12.34ms]")).toBe("parses a retro");
    expect(firstFailure("   ✕ parses a retro 3ms")).toBe("parses a retro");
  });

  test("strips the colours a terminal report leaves", () => {
    expect(firstFailure("\x1b[31m(fail)\x1b[0m parses a retro")).toBe("parses a retro");
  });

  test("an output with no failing line names nothing", () => {
    expect(firstFailure("all tests passed")).toBeUndefined();
    expect(firstFailure("")).toBeUndefined();
  });
});

describe("failureSignature", () => {
  test("two runs of one failing case share a signature", () => {
    const first = failureSignature(1, "(fail) parses a retro [1.00ms]\n2 failures.");
    const second = failureSignature(1, "(fail) parses a retro [98.76ms]\n5 failures.");
    expect(first.key).toBe(second.key);
    expect(first.detail).toBe("parses a retro");
  });

  test("a different failing case or exit is a different signature", () => {
    const one = failureSignature(1, "(fail) parses a retro");
    const other = failureSignature(1, "(fail) renders a retro");
    expect(one.key).not.toBe(other.key);
    const exit = failureSignature(2, "(fail) parses a retro");
    expect(exit.key).toBe(one.key);
    expect(exit.exit).toBe(2);
  });

  test("an unreadable failure hashes its whole output", () => {
    const one = failureSignature(139, "Segmentation fault");
    expect(one.detail).toBeUndefined();
    expect(one.key).toHaveLength(12);
    expect(failureSignature(139, "Segmentation fault").key).toBe(one.key);
    expect(failureSignature(139, "Out of memory").key).not.toBe(one.key);
  });
});
