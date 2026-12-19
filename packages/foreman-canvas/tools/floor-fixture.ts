/**
 * A fixed floor for floor screenshots (`floor-shot.ts`): eight made-up
 * projects, each with the same pipeline drawing (`tests/fixtures/floor-drawing.json`),
 * tasks at several of its blocks, hand terminals and task agents, and waits
 * between projects. It is the HUD fixture's fleet (`hud-fixture.ts`) with a
 * floor worth looking at: busy and idle projects side by side, a deck, a
 * project that needs the operator, and belts in both directions.
 */
import type { FactoryToken, FactoryView } from "foreman/factory-view";
import drawing from "../tests/fixtures/floor-drawing.json" with { type: "json" };
import { factory as hudFactory } from "./hud-fixture.ts";

/** A stage with nothing to take, as a quiet floor shows every stage. */
const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;

export const FLOOR_PROJECTS = [
  "atlas",
  "beacon",
  "cartograph",
  "delta-ui",
  "ember",
  "fjord",
  "granary",
  "harbor",
];

const token = (
  key: string,
  project: string,
  node: string | null,
  over: Partial<FactoryToken> = {},
): FactoryToken => ({
  key,
  label: `Task ${key} of ${project}`,
  project,
  parent: null,
  lane: "queue",
  state: "waiting",
  node,
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: null,
  startedAt: null,
  changes: null,
  ...over,
});

const running = (over: Partial<FactoryToken>): Partial<FactoryToken> => ({
  lane: "working",
  state: "running",
  startedAt: "2026-12-12T14:10:00.000Z",
  ...over,
});

const TOKENS: ReadonlyArray<FactoryToken> = [
  token("ts-a00001", "atlas", "queue"),
  token("ts-a00002", "atlas", "queue"),
  token("ts-a00003", "atlas", "queue"),
  token("ts-a00004", "atlas", "author", running({ terminal: "shot-host/atlas-author" })),
  token("ts-a00005", "atlas", "review", { lane: "review" }),
  token("ts-b00001", "beacon", "review-gate", {
    lane: "yours",
    state: "parked",
    actions: ["descend"],
  }),
  token("ts-b00002", "beacon", "queue"),
  ...Array.from({ length: 6 }, (_, i) => token(`ts-c0000${i + 1}`, "cartograph", "queue")),
  token("ts-c00007", "cartograph", "author", running({ terminal: "shot-host/cartograph-author" })),
  token("ts-c00008", "cartograph", "land-gate"),
  token(
    "ts-e00001",
    "ember",
    "review",
    running({ lane: "review", terminal: "shot-host/ember-review" }),
  ),
  token("ts-e00002", "ember", "land-gate"),
  token("ts-f00001", "fjord", null, { lane: "blocked", state: "blocked" }),
  token("ts-h00001", "harbor", "queue"),
  token("ts-h00002", "harbor", "queue"),
];

/** The factory reading: the HUD fixture's, over the floor's projects. */
export const floorFactory: FactoryView = {
  ...hudFactory,
  boxes: FLOOR_PROJECTS.map((project, column) => ({
    project,
    column,
    row: 0,
    directory: `/work/${project}`,
    stopped: [],
    unreachable: null,
    tokens: TOKENS.filter((one) => one.project === project),
    stalls: {
    queue: IDLE_STALL,
    author: IDLE_STALL,
    review: IDLE_STALL,
    proof: IDLE_STALL,
    landing: IDLE_STALL,
  },
  })),
  links: [
    { from: "atlas", to: "fjord", count: 2 },
    { from: "beacon", to: "atlas", count: 1 },
    { from: "cartograph", to: "harbor", count: 3 },
    { from: "granary", to: "atlas", count: 1 },
    { from: "ember", to: "cartograph", count: 1 },
  ],
};

const terminal = (
  address: string,
  project: string,
  name: string,
  status: "idle" | "working" | "blocked",
  task?: string,
) => ({
  address,
  cols: 80,
  rows: 24,
  cwd: `/work/${project}`,
  name,
  status,
  ...(task === undefined ? {} : { labels: { "fm.task": task } }),
});

const TERMINALS = [
  terminal("shot-host/atlas-shell", "atlas", "atlas shell", "idle"),
  terminal("shot-host/atlas-editor", "atlas", "atlas editor", "working"),
  terminal("shot-host/atlas-author", "atlas", "atlas author", "working", "ts-a00004"),
  terminal("shot-host/beacon-shell", "beacon", "beacon shell", "blocked"),
  terminal("shot-host/cartograph-shell", "cartograph", "cartograph shell", "idle"),
  terminal("shot-host/cartograph-server", "cartograph", "cartograph server", "working"),
  terminal(
    "shot-host/cartograph-author",
    "cartograph",
    "cartograph author",
    "working",
    "ts-c00007",
  ),
  terminal("shot-host/delta-shell", "delta-ui", "delta-ui shell", "idle"),
  terminal("shot-host/ember-review", "ember", "ember review", "working", "ts-e00001"),
  terminal("shot-host/harbor-shell", "harbor", "harbor shell", "idle"),
  terminal("shot-host/harbor-tests", "harbor", "harbor tests", "blocked"),
];

/** What `tests/floor_shot.gd` reads: the reading, the terminals, every project's drawing. */
export const floorShotFixture = {
  factory: floorFactory,
  terminals: Object.fromEntries(TERMINALS.map((one) => [one.address, one])),
  drawing,
  /** The project the closer shots look at: the busiest line. */
  focus: "atlas",
  /** A project with one card and no task, the narrowest content. */
  narrow: "delta-ui",
  /** The project the hover shot points at: it waits on one project and feeds another. */
  hovered: "cartograph",
};

