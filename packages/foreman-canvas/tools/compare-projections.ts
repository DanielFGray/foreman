#!/usr/bin/env bun
/**
 * Compares what Godot read of each Factory value (`godot-projection.jsonl`,
 * from tests/decode.gd) with what Effect generated (`projection.jsonl`, from
 * tools/arbitrary.ts). A value Godot did not decode is a `null` line there,
 * already counted as a failure by decode.gd, and is skipped here.
 *
 * Usage: tools/compare-projections.ts <dir>
 */
const dir = process.argv[2];
const read = async (name: string) =>
  (await Bun.file(`${dir}/${name}`).text()).split("\n").filter((line) => line !== "");
const want = await read("projection.jsonl");
const got = await read("godot-projection.jsonl");
let mismatches = 0;
let skipped = 0;
for (let i = 0; i < want.length; i++) {
  const effect = JSON.parse(want[i]!);
  const godot = got[i] === undefined ? undefined : JSON.parse(got[i]!);
  if (godot === null) {
    skipped++;
    continue;
  }
  if (!Bun.deepEquals(effect, godot, true)) {
    mismatches++;
    if (mismatches <= 3) {
      console.error(
        `projection ${i} differs:\n  effect ${JSON.stringify(effect).slice(0, 300)}\n  godot  ${JSON.stringify(godot).slice(0, 300)}`,
      );
    }
  }
}
console.log(
  `compare: ${want.length - skipped - mismatches} of ${want.length - skipped} decoded projections equal Effect's, ${mismatches} mismatches`,
);
process.exit(mismatches === 0 ? 0 : 1);
