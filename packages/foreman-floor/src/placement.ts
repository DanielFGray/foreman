/** Where the floor's tasks and terminals stand, and which terminals run. Pure. */
import type { Rect } from "foreman/floor-view";
import { type Camera, FLAT_FROM, isInView, type Vec } from "./camera.ts";
import type { Floor, FloorTask } from "./contract.ts";

/** A card for a task whose agent has a terminal: a title, and the terminal under it. */
export const CARD = { w: 420, h: 280, title: 24 };
const CARD_GAP = 24;

export interface PlacedCard {
  readonly address: string;
  readonly task: FloorTask;
  readonly rect: Rect;
  /** Where its line to the task's block starts. */
  readonly from: Vec;
}

/**
 * The cards in one row under the line, in the order of their blocks, so no two
 * cards and no card and block share a place. The row is centred on the line.
 */
export const placeCards = ({ region, tasks, blocks }: Floor): ReadonlyArray<PlacedCard> => {
  const held = tasks.flatMap(({ at, terminal, ...task }) =>
    at === null || terminal === null
      ? []
      : [{ address: terminal, at, task: { ...task, at, terminal } }],
  );
  // Two tasks can name one terminal; it has one card.
  const once = [...new Map(held.map((card) => [card.address, card])).values()].toSorted(
    (a, b) => a.at.x - b.at.x || a.at.y - b.at.y,
  );
  const width = once.length * (CARD.w + CARD_GAP) - CARD_GAP;
  const left = region.x + region.w / 2 - width / 2;
  return once.map(({ address, task, at }, index) => {
    const block = blocks.find(({ id }) => id === task.block);
    return {
      address,
      task,
      rect: {
        x: left + index * (CARD.w + CARD_GAP),
        y: region.y + region.h + 2 * CARD_GAP,
        w: CARD.w,
        h: CARD.h,
      },
      from: { x: at.x, y: block === undefined ? at.y : block.rect.y + block.rect.h },
    };
  });
};

/** The rectangle that holds the line and its cards. */
export const extentOf = ({ region }: Floor, cards: ReadonlyArray<PlacedCard>): Rect => {
  const rects = [region, ...cards.map(({ rect }) => rect)];
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  return {
    x,
    y,
    w: Math.max(...rects.map((rect) => rect.x + rect.w)) - x,
    h: Math.max(...rects.map((rect) => rect.y + rect.h)) - y,
  };
};

const MAX_LIVE = 12;
/** Screen pixels a card is wide when its terminal starts, and when it stops. */
const START_WIDTH = 160;
const KEEP_WIDTH = 120;

/**
 * The cards whose terminals run: on a flat floor, in the pane and large enough
 * to make out, the nearest to its middle first. One that runs now stays a
 * little longer, so a small move does not start and stop it.
 */
export const liveCards = (
  cards: ReadonlyArray<PlacedCard>,
  camera: Camera,
  pane: Vec,
  live: ReadonlySet<string>,
): ReadonlySet<string> => {
  const far = ({ rect }: PlacedCard) =>
    Math.hypot(rect.x + rect.w / 2 - camera.at.x, rect.y + rect.h / 2 - camera.at.y);
  const wanted = cards
    .filter(
      ({ address, rect }) =>
        camera.zoom >= FLAT_FROM &&
        rect.w * camera.zoom >= (live.has(address) ? KEEP_WIDTH : START_WIDTH) &&
        isInView(camera, rect, pane),
    )
    .toSorted((a, b) => far(a) - far(b))
    .slice(0, MAX_LIVE);
  return new Set(wanted.map(({ address }) => address));
};

/** How high a block with this many tasks stands on the tilted floor, in floor units. */
export const riseOf = (tasks: number) => Math.min(160, 12 + 8 * Math.sqrt(tasks));
