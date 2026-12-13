import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * A test that waits a fixed wall-clock time for an async result loses under
 * load. It waits on the event instead (`until`, `quiet`, `listening` in
 * `test-wait.ts`, a stream element, a promise) or drives time with TestClock.
 * A wait that has no event to wait on, such as "nothing more arrives" or a real
 * delay the code under test needs, says so with a `// fixed wait: <why>` comment
 * on its line or the line above. A timeout is a hang guard, so `HANG_GUARD`.
 */
const FIXED_WAIT = [
  /\b(?:Bun|Effect)\.sleep\(/,
  /\bsetTimeout\(\s*[^,()]+,\s*[^0\s)]/,
  /\bSchedule\.(?:spaced|fixed)\(/,
];

/** A limit shorter than the hang guard is a budget the test can lose under load. */
const SHORT_LIMIT = /"(\d+)\s+(millis|seconds?)"|Duration\.(seconds|millis)\((\d+)\)/g;
const hasShortLimit = (line: string) =>
  /\b(?:timeout|timeoutOption|timeoutOrElse|fetchPluginStatus)\b/.test(line) &&
  [...line.matchAll(SHORT_LIMIT)].some((match) => {
    const amount = Number(match[1] ?? match[4]);
    const unit = match[2] ?? match[3];
    return amount * (unit!.startsWith("sec") ? 1000 : 1) < 30_000;
  });
const MARKER = /fixed wait:/;

const roots = ["foreman/src", "foreman-plugins/src", "foreman-plugins/plugins", "foreman-ui/test"];
// The tasks panel replaces this plugin, so its tests are not worth reworking.
const SKIPPED = /\/plugins\/task-list\//;

const hits = async () => {
  const packages = join(import.meta.dir, "..", "..");
  const found: Array<string> = [];
  for (const root of roots) {
    for await (const path of new Bun.Glob("**/*.test.{ts,tsx,js}").scan(join(packages, root))) {
      if (SKIPPED.test(`/${root}/${path}`)) continue;
      const file = `${root}/${path}`;
      if (file.endsWith("fixed-waits.test.ts")) continue;
      const lines = (await Bun.file(join(packages, file)).text()).split("\n");
      lines.forEach((line, index) => {
        if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
        if (!FIXED_WAIT.some((pattern) => pattern.test(line)) && !hasShortLimit(line)) return;
        if (MARKER.test(line) || MARKER.test(lines[index - 1] ?? "")) return;
        found.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }
  }
  return found;
};

describe("tests wait on events", () => {
  test("no test waits a fixed time without saying why", async () => {
    expect(await hits()).toEqual([]);
  });
});
