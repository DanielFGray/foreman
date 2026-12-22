import type { FactoryToken, FactoryView } from "foreman/factory-view";

export const token = (over: Partial<FactoryToken> = {}): FactoryToken => ({
  key: "ts-1",
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "queue",
  state: "waiting",
  node: null,
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: null,
  startedAt: null,
  changes: null,
  ...over,
});

export const boxOf = (project: string, tokens: ReadonlyArray<FactoryToken>) => ({
  project,
  column: 0,
  row: 0,
  directory: `/work/${project}`,
  stopped: [],
  unreachable: null,
  tokens: [...tokens],
  stalls: {
    queue: IDLE_STALL,
    author: IDLE_STALL,
    review: IDLE_STALL,
    proof: IDLE_STALL,
    landing: IDLE_STALL,
  },
});

export const reading = (boxes: ReadonlyArray<ReturnType<typeof boxOf>>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  mode: "running",
  slots: 1,
  slotStalls: [],
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [...boxes],
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;
