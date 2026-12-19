/**
 * One project's floor, as a front end draws it: the region the project's
 * blocks occupy, each block's rectangle, and each task token at the block it
 * stands at. The positions come from the pipeline drawing (`pipeline-layout.ts`,
 * which lays blocks out in TypeScript), so a renderer never computes them.
 * Pure: no I/O, so a browser bundle can import it.
 */
import { Schema as S } from "effect";
import type { FactoryBox, FactoryToken, Stall } from "./factory-view.ts";
import type { DrawingView } from "./pipeline-view.ts";

/** The space kept between the outermost blocks and the region's edge. */
export const FLOOR_PAD = 24;

export const Rect = S.Struct({ x: S.Finite, y: S.Finite, w: S.Finite, h: S.Finite });
export type Rect = typeof Rect.Type;

export const FloorBlock = S.Struct({ id: S.String, kind: S.String, rect: Rect });
export type FloorBlock = typeof FloorBlock.Type;

/** A token at its block's centre. `at` is null for a task no block holds (blocked or landed). */
export const FloorToken = S.Struct({
  key: S.String,
  label: S.String,
  state: S.String,
  at: S.NullOr(S.Struct({ x: S.Finite, y: S.Finite })),
});
export type FloorToken = typeof FloorToken.Type;

export const ProjectFloor = S.Struct({
  project: S.String,
  region: Rect,
  blocks: S.Array(FloorBlock),
  tokens: S.Array(FloorToken),
});
export type ProjectFloor = typeof ProjectFloor.Type;

const centreOf = (rect: Rect) => ({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 });

/**
 * The floor of one project. Its region is the blocks' bounding box, padded by
 * `FLOOR_PAD`; a project with no blocks drawn gets an empty region of the pad
 * alone, so the caller can still place the project's label.
 */
export const projectFloor = (box: FactoryBox, drawing: DrawingView): ProjectFloor => {
  const blocks = drawing.blocks.map((block) => ({
    id: block.id,
    kind: block.kind,
    rect: { x: block.x, y: block.y, w: block.w, h: block.h },
  }));
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const region =
    blocks.length === 0 ? { x: 0, y: 0, w: 0, h: 0 } : boundsOf(blocks.map((block) => block.rect));
  return {
    project: box.project,
    region: pad(region, FLOOR_PAD),
    blocks,
    tokens: box.tokens.map((token) => tokenOn(token, byId)),
  };
};

const tokenOn = (token: FactoryToken, blocks: ReadonlyMap<string, FloorBlock>): FloorToken => {
  const block = token.node === null ? undefined : blocks.get(token.node);
  return {
    key: token.key,
    label: token.label,
    state: token.state,
    at: block === undefined ? null : centreOf(block.rect),
  };
};

const boundsOf = (rects: ReadonlyArray<Rect>): Rect => {
  const left = Math.min(...rects.map((r) => r.x));
  const top = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.w));
  const bottom = Math.max(...rects.map((r) => r.y + r.h));
  return { x: left, y: top, w: right - left, h: bottom - top };
};

const pad = (rect: Rect, by: number): Rect => ({
  x: rect.x - by,
  y: rect.y - by,
  w: rect.w + by * 2,
  h: rect.h + by * 2,
});

/**
 * A stall in one line. `clock` writes an ISO instant as the reader's local
 * time; the herdr card (`stallText` in `packages/foreman-herdr/factory/stalls.js`)
 * writes the same words.
 */
export const stallText = (stall: Stall, clock: (iso: string) => string): string => {
  switch (stall._tag) {
    case "working":
      return "working";
    case "no-input":
      return stall.why === null ? "no input" : `no input: ${stall.waiting} held, ${stall.why}`;
    case "output-full":
      return `output full: waits on ${stall.waitsOn}`;
    case "no-power":
      return `no power: ${stall.accounts.join(", ")}, ${
        stall.freeAt === null ? "return unknown" : `back ${clock(stall.freeAt)}`
      }`;
  }
};
