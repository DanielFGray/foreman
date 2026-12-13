import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_LAYOUT, editCanvas, placeCards } from "./floor-layout.ts";
import { floorPlace, readFloorLayout } from "./floor-layout-file.ts";
import { EMPTY_PANELS } from "./panel-layout.ts";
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
    const before = { ...EMPTY_LAYOUT, cards: { a: { x: 0, y: 0 }, b: { x: 20, y: 40 } } };
    expect(
      placeCards(before, [
        { project: "b", x: 60, y: 0 },
        { project: "c", x: 0, y: 80 },
      ]),
    ).toEqual({
      ...EMPTY_LAYOUT,
      cards: { a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, c: { x: 0, y: 80 } },
    });
  });
});

describe("editCanvas", () => {
  test("sets places, forgets those given null, and keeps the rest and the floor's cards", () => {
    const before = {
      cards: { a: { x: 0, y: 0 } },
      canvas: {
        projects: { p: { x: 1, y: 1 } },
        terminals: { "t@1": { x: 5, y: 5 }, "u@2": { x: 6, y: 6 } },
        strips: { p: [{ cards: ["u@2"] }], r: [{ cards: ["w@4"] }] },
        panels: EMPTY_PANELS,
      },
    };
    expect(
      editCanvas(before, {
        projects: { q: { x: 2, y: 2 } },
        terminals: { "t@1": null, "v@3": { x: 7, y: 7 } },
        strips: { p: [{ cards: ["u@2", "x@5"], width: "1/2" }, { cards: ["y@6"] }], r: null },
      }),
    ).toEqual({
      cards: { a: { x: 0, y: 0 } },
      canvas: {
        projects: { p: { x: 1, y: 1 }, q: { x: 2, y: 2 } },
        terminals: { "u@2": { x: 6, y: 6 }, "v@3": { x: 7, y: 7 } },
        strips: { p: [{ cards: ["u@2", "x@5"], width: "1/2" }, { cards: ["y@6"] }] },
        panels: EMPTY_PANELS,
      },
    });
  });

  test("applies panel edits in order, to the panels alone", () => {
    const edited = editCanvas(EMPTY_LAYOUT, {
      projects: {},
      terminals: {},
      panels: [
        { _tag: "Move", key: "a/x", to: { _tag: "Dock", edge: "right" } },
        { _tag: "EdgeSize", edge: "right", size: 0.3 },
        { _tag: "Move", key: "a/x", to: { _tag: "Dock", edge: "left" } },
      ],
    });
    expect(edited.canvas.panels).toEqual({
      edges: { left: { groups: [{ panels: ["a/x"] }] }, right: { size: 0.3, groups: [] } },
    });
    expect({ ...edited.canvas, panels: EMPTY_PANELS }).toEqual(EMPTY_LAYOUT.canvas);
  });

  test("a panel layout written with a key twice is read back canonical", async () => {
    mkdirSync(join(folder, "nested"), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        cards: {},
        canvas: {
          projects: {},
          terminals: {},
          panels: {
            edges: {
              left: { groups: [{ panels: ["a/x"] }] },
              right: { groups: [{ panels: ["a/x"] }] },
            },
          },
        },
      }),
    );
    expect((await run(readFloorLayout)).canvas.panels).toEqual({
      edges: { left: { groups: [{ panels: ["a/x"] }] } },
    });
    rmSync(file);
  });

  test("a canvas layout written before strips decodes with none", async () => {
    mkdirSync(join(folder, "nested"), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ cards: {}, canvas: { projects: { p: { x: 1, y: 2 } }, terminals: {} } }),
    );
    expect((await run(readFloorLayout)).canvas).toEqual({
      projects: { p: { x: 1, y: 2 } },
      terminals: {},
      strips: {},
      panels: EMPTY_PANELS,
    });
    rmSync(file);
  });

  test("a file written before the canvas had places decodes with none", async () => {
    mkdirSync(join(folder, "nested"), { recursive: true });
    writeFileSync(file, JSON.stringify({ cards: { a: { x: 20, y: 40 } } }));
    expect(await run(readFloorLayout)).toEqual({ ...EMPTY_LAYOUT, cards: { a: { x: 20, y: 40 } } });
    rmSync(file);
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
    expect(saved.canvas).toEqual(EMPTY_LAYOUT.canvas);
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
