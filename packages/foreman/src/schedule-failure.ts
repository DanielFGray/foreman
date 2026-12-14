/**
 * The failure signature a clock schedule deduplicates on: the command's exit
 * code, and a key read from its output.
 *
 * The key is the first failing test or case the output names, when a runner
 * the schedule's output speaks to is recognised; otherwise it is the hash of
 * the whole output. A name survives an output that changes around it — new
 * timings, a different count of passing tests — so two runs of the same
 * failing command share one signature, and the schedule's failure task stays
 * one task. A hash deduplicates only identical output, which is the best an
 * unreadable failure offers.
 *
 * Pure module: the output is a string; where it came from is the caller's.
 */
import { createHash } from "node:crypto";

export interface FailureSignature {
  readonly exit: number;
  /** The compact key two runs of the same failure share. */
  readonly key: string;
  /** The failing test's name, when one was read; the title uses it. */
  readonly detail: string | undefined;
}

/** The first line patterns a recognised runner prints for a failing case. */
const PATTERNS: ReadonlyArray<RegExp> = [
  // go: --- FAIL: TestName
  /^--- FAIL: (\S+)/,
  // bun: (fail) file > suite > name
  /^\(fail\)\s+(.+?)\s*$/,
  // jest and vitest: ● name, ✕ name
  /^\s*●\s+(.+?)\s*$/,
  /^\s*[✕×✗]\s+(.+?)\s*$/,
  // jest and vitest: FAIL path > suite > name
  /^FAIL\s+(.+?)\s*$/,
  // pytest: FAILED tests/retro_test.py::test_parses - AssertionError
  /^FAILED[: ]\s*(.+?)(?:\s+-\s|$)/,
  /^(test .*?) \.\.\. FAILED\s*$/,
  // TAP: not ok 12 - name
  /^not ok \d+\s+-?\s*(.+?)\s*$/,
];

/** Control sequences a terminal report leaves in captured output. */
const ESCAPE = String.fromCharCode(27); // the ANSI escape control character
const ANSI = new RegExp(`${ESCAPE}\\[[0-9;]*[A-Za-z]`, "g");

/** Durations a runner appends to a name, which differ between runs. */
const TIMING = /\s+[[(]?\d[\d.,]*\s*(?:ms|s|m[is]?|µs|seconds?|minutes?)[)\]]?\s*$/gi;

const clean = (line: string): string => line.replaceAll(ANSI, "").replaceAll(TIMING, "").trim();

/** The name of the first failing case the output names, or undefined. */
export const firstFailure = (output: string): string | undefined => {
  for (const line of output.split("\n")) {
    const text = clean(line);
    for (const pattern of PATTERNS) {
      const found = pattern.exec(text);
      if (found !== null) {
        const name = clean(found[1] ?? "");
        if (name !== "") return name;
      }
    }
  }
  return undefined;
};

/**
 * The signature of one failed run: its exit code, and the hash of the first
 * failing case's name when one was read, else of the whole output.
 */
export const failureSignature = (exit: number, output: string): FailureSignature => {
  const detail = firstFailure(output);
  const key = createHash("sha256")
    .update(detail ?? clean(output))
    .digest("hex")
    .slice(0, 12);
  return { exit, key, detail };
};
