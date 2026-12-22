/** Foreman's readings for tests: one project's line of three blocks, and the tasks a test names. */
import type { FactoryBox, FactoryToken, FactoryView } from "foreman/factory-view";
import type { BlockView, ShownPipeline } from "foreman/pipeline-view";

export const token = (
  key: string,
  node: string | null,
  state: FactoryToken["state"] = "waiting",
  terminal: string | null = null,
): FactoryToken => ({
  key,
  label: `Task ${key}`,
  project: "shop",
  parent: null,
  lane: "queue",
  state,
  node,
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal,
  startedAt: null,
  changes: null,
});

export const box = (project: string, tokens: ReadonlyArray<FactoryToken>): FactoryBox => ({
  project,
  column: 0,
  row: 0,
  directory: `/srv/${project}`,
  stopped: [],
  unreachable: null,
  tokens,
  stalls: {
    queue: { _tag: "working" },
    author: { _tag: "output-full", waitsOn: "review" },
    review: { _tag: "no-input", waiting: 0, why: null },
    proof: { _tag: "working" },
    landing: { _tag: "working" },
  },
});

export const factory = (...boxes: ReadonlyArray<FactoryBox>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  mode: "running",
  slots: 1,
  slotStalls: [{ task: "a1", stall: { _tag: "working" } }],
  running: 1,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes,
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

const block = (id: string, kind: BlockView["kind"], x: number): BlockView => ({
  id,
  kind,
  icon: "",
  summary: "",
  facing: "right",
  x,
  y: 0,
  w: 100,
  h: 40,
});

export const pipeline = (project: string): ShownPipeline => ({
  project,
  drawn: true,
  choices: {
    insertable: [],
    composites: [],
    commands: [],
    steps: [],
    roles: [],
    landings: [],
    unsaved: [],
  },
  composites: {},
  commands: {},
  offers: { rungs: [], reviewers: [] },
  pipeline: { nodes: [] },
  problems: [],
  warnings: [],
  drawing: {
    flow: "across",
    width: 500,
    height: 40,
    blocks: [
      block("queue", "source", 0),
      block("author", "agent", 200),
      block("land", "land", 400),
    ],
    wires: [
      {
        from: "queue",
        port: "next",
        to: "author",
        label: "",
        back: false,
        points: [
          [100, 20],
          [200, 20],
        ],
        anchor: [150, 20],
        plus: [150, 20],
      },
    ],
  },
  draft: null,
});
