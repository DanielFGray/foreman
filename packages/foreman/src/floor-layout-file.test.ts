import { afterAll, expect, layer, test } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_LAYOUT, editCanvas } from "./floor-layout.ts";
import { floorOrder, readFloorLayout } from "./floor-layout-file.ts";
import { EMPTY_PANELS } from "./panel-layout.ts";
import { Paths } from "./paths.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-floor-layout-"));
const file = join(folder, "nested", "floor-layout.json");
process.env["FOREMAN_FLOOR_LAYOUT"] = file;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

layer(Layer.mergeAll(Paths.layer, BunServices.layer), { excludeTestServices: true })(
  "editCanvas",
  (it) => {
    test("sets places, forgets those given null, and keeps the rest and the floor's order", () => {
      const before = {
        order: ["a"],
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
        order: ["a"],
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

    it.effect("a panel layout written with a key twice is read back canonical", () =>
      Effect.gen(function* () {
        mkdirSync(join(folder, "nested"), { recursive: true });
        writeFileSync(
          file,
          JSON.stringify({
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
        expect((yield* readFloorLayout).canvas.panels).toEqual({
          edges: { left: { groups: [{ panels: ["a/x"] }] } },
        });
        rmSync(file);
      }),
    );

    it.effect("a canvas layout written before strips decodes with none", () =>
      Effect.gen(function* () {
        mkdirSync(join(folder, "nested"), { recursive: true });
        writeFileSync(
          file,
          JSON.stringify({ canvas: { projects: { p: { x: 1, y: 2 } }, terminals: {} } }),
        );
        expect((yield* readFloorLayout).canvas).toEqual({
          projects: { p: { x: 1, y: 2 } },
          terminals: {},
          strips: {},
          panels: EMPTY_PANELS,
        });
        rmSync(file);
      }),
    );

    it.effect(
      "a file of free card places reads as their reading order, and a write keeps that order",
      () =>
        Effect.gen(function* () {
          mkdirSync(join(folder, "nested"), { recursive: true });
          const places = { b: { x: 360, y: 0 }, c: { x: 0, y: 300 }, a: { x: 0, y: 0 } };
          writeFileSync(file, JSON.stringify({ cards: places }));
          expect(yield* readFloorLayout).toEqual({ ...EMPTY_LAYOUT, order: ["a", "b", "c"] });
          const saved = yield* floorOrder({ order: ["c", "a", "b"] });
          expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
          rmSync(file);
        }),
    );
  },
);

layer(Layer.mergeAll(Paths.layer, BunServices.layer), { excludeTestServices: true })(
  "the layout file",
  (it) => {
    it.effect("a missing file is the empty layout", () =>
      Effect.gen(function* () {
        expect(yield* readFloorLayout).toEqual(EMPTY_LAYOUT);
      }),
    );

    it.effect("a saved order is read back, and a later save replaces it", () =>
      Effect.gen(function* () {
        yield* floorOrder({ order: ["a", "b"] });
        const saved = yield* floorOrder({ order: ["b", "a"] });
        expect(saved.order).toEqual(["b", "a"]);
        expect(saved.canvas).toEqual(EMPTY_LAYOUT.canvas);
        expect(yield* readFloorLayout).toEqual(saved);
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
      }),
    );

    it.effect("a file that does not decode reads as empty and is not replaced by a write", () =>
      Effect.gen(function* () {
        writeFileSync(file, "{ nope");
        expect(yield* readFloorLayout).toEqual(EMPTY_LAYOUT);
        yield* Effect.flip(floorOrder({ order: ["a"] }));
        expect(readFileSync(file, "utf8")).toBe("{ nope");
      }),
    );
  },
);
