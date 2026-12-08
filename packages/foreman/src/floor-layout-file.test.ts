import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_LAYOUT, placeCards } from "./floor-layout.ts";
import { floorPlace, readFloorLayout } from "./floor-layout-file.ts";
import { Paths } from "./paths.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-floor-layout-"));
const file = join(folder, "nested", "floor-layout.json");
process.env["FOREMAN_FLOOR_LAYOUT"] = file;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Paths | import("effect").FileSystem.FileSystem | import("effect").Path.Path
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(Layer.mergeAll(Paths.layer, BunServices.layer))));

describe("placeCards", () => {
  test("sets the named cards and keeps the others", () => {
    const before = { cards: { a: { x: 0, y: 0 }, b: { x: 20, y: 40 } } };
    expect(
      placeCards(before, [
        { project: "b", x: 60, y: 0 },
        { project: "c", x: 0, y: 80 },
      ]),
    ).toEqual({
      cards: { a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, c: { x: 0, y: 80 } },
    });
  });
});

describe("the layout file", () => {
  test("a missing file is the empty layout", async () => {
    expect(await run(readFloorLayout)).toEqual(EMPTY_LAYOUT);
  });

  test("a saved place is read back, and a later save keeps the earlier cards", async () => {
    await run(floorPlace({ places: [{ project: "a", x: 20, y: 40 }] }));
    const saved = await run(floorPlace({ places: [{ project: "b", x: 380, y: 0 }] }));
    expect(saved.cards).toEqual({ a: { x: 20, y: 40 }, b: { x: 380, y: 0 } });
    expect(await run(readFloorLayout)).toEqual(saved);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
  });

  test("a file that does not decode reads as empty and is not replaced by a write", async () => {
    writeFileSync(file, "{ nope");
    expect(await run(readFloorLayout)).toEqual(EMPTY_LAYOUT);
    await expect(run(floorPlace({ places: [{ project: "a", x: 0, y: 0 }] }))).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe("{ nope");
  });
});
