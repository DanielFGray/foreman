/**
 * A fixed fleet for HUD screenshots and layout checks: one factory reading,
 * the events, the policy and the terminals that wait for the operator. It is
 * made up, so it names no real project, host or path, and it is rich on
 * purpose: many projects, long titles, quota meters low, middle and high,
 * every event kind, several rows that need the operator, and a power reading.
 *
 * Instants are fixed, so two shots of one commit agree; the waiting
 * terminals' `since` is relative to `now`, so their ages read the same
 * whenever the shot runs.
 */
import type { FactoryToken, FactoryView } from "foreman/factory-view";
import type { FleetEvent } from "foreman/fleet-events";
import { DEFAULT_POLICY, type Policy } from "foreman/policy";
import type { Item as WaitingTerminal } from "../../foreman-plugins/plugins/agent-attention/attention.ts";

/** A stage with nothing to take, as a quiet floor shows every stage. */
const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;

const GB = 1024 ** 3;

/** The projects on the floor, in the order the reading lists them. */
export const PROJECTS = [
  "atlas",
  "beacon",
  "cartograph",
  "delta-ui",
  "ember",
  "fjord",
  "granary",
  "harbor",
  "inkwell",
  "juniper",
  "kestrel",
  "lumen",
  "meridian",
  "nimbus",
  "orchard",
  "pylon",
  "quarry",
  "relay",
  "sextant",
  "tundra",
  "umber",
  "vellum",
];

const token = (over: Partial<FactoryToken> & Pick<FactoryToken, "key" | "label" | "project">) =>
  ({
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
  }) satisfies FactoryToken;

export const selectedTask = token({
  key: "ts-b22d02",
  label:
    "The first command hangs until its server starts, although subsequent requests from the same terminal complete immediately",
  project: "beacon",
  lane: "yours",
  state: "parked",
  node: "review",
  actions: ["descend"],
});

const TOKENS: ReadonlyArray<FactoryToken> = [
  token({
    key: "ts-a11c01",
    label: "Command runner: stdin JSON, stdout or exit status, run snapshot, plugin slots, timeout",
    project: "atlas",
    lane: "working",
    state: "running",
    node: "author",
    terminal: "w1:atlas-author",
    startedAt: "2026-12-12T13:10:00.000Z",
  }),
  selectedTask,
  token({
    key: "ts-c33e03",
    label: "Proving lock on break",
    project: "cartograph",
    lane: "review",
    state: "waiting",
    node: "review",
  }),
  token({
    key: "ts-d44f04",
    label: "Tidy the region header when a project has no terminals",
    project: "delta-ui",
    lane: "landed",
    state: "landed",
  }),
  token({
    key: "ts-e55a05",
    label: "Split the importer into a reader and a writer so a failed write keeps the read",
    project: "ember",
    lane: "review",
    state: "running",
    node: "review",
    terminal: "w1:ember-review",
    startedAt: "2026-12-12T14:33:00.000Z",
  }),
  token({
    key: "ts-f66b06",
    label: "Retry the upload once on a reset connection",
    project: "fjord",
    lane: "blocked",
    state: "blocked",
  }),
];

const box = (project: string, column: number) => ({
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
});

/** The factory reading every plugin that injects `Factory` reads. */
export const factory: FactoryView = {
  observedAt: "2026-12-12T14:55:00.000Z",
  dispatcher: { state: "running" },
  paused: false,
  slots: 3,
  slotStalls: [],
  running: 2,
  availableMemory: 9.1 * GB,
  power: {
    machine: {
      total: 15.4 * GB,
      psi: { some: 0.4, full: 0 },
      load: { one: 3.2, five: 2.8, fifteen: 2.1 },
      cpu: 41,
    },
    terminals: [
      {
        address: "w1:atlas-author",
        task: "ts-a11c01",
        project: "atlas",
        pss: 1.6 * GB,
        cpu: 22,
        processes: 9,
        top: [{ pid: 4101, name: "bun", pss: 0.9 * GB }],
      },
      {
        address: "w1:ember-review",
        task: "ts-e55a05",
        project: "ember",
        pss: 0.7 * GB,
        cpu: 4,
        processes: 5,
        top: [{ pid: 4202, name: "node", pss: 0.4 * GB }],
      },
    ],
    projects: [
      { project: "atlas", pss: 1.6 * GB, cpu: 22 },
      { project: "ember", pss: 0.7 * GB, cpu: 4 },
    ],
    tasks: [
      { task: "ts-a11c01", project: "atlas", pss: 1.6 * GB, cpu: 22 },
      { task: "ts-e55a05", project: "ember", pss: 0.7 * GB, cpu: 4 },
    ],
    leftovers: [],
    history: [{ stepMs: 5000, points: [] }],
    kills: [],
  },
  lanes: ["blocked", "queue", "working", "review", "yours", "landed"] as FactoryView["lanes"],
  boxes: PROJECTS.map((project, column) => box(project, column)),
  links: [
    { from: "atlas", to: "fjord", count: 2 },
    { from: "beacon", to: "atlas", count: 1 },
    { from: "cartograph", to: "harbor", count: 3 },
    { from: "granary", to: "atlas", count: 1 },
    { from: "lumen", to: "ember", count: 1 },
  ],
  alerts: [
    {
      scope: "task",
      key: "ts-b22d02",
      project: "beacon",
      text: "needs you: the block it waits at has no rung left that has not failed it",
      detail: null,
      actions: ["descend"],
    },
    {
      scope: "task",
      key: "ts-c33e03",
      project: "cartograph",
      text: "review asks: Proving lock on break",
      detail: null,
      actions: ["release"],
    },
    {
      scope: "line",
      key: null,
      project: "granary",
      text: "held: the checkout has uncommitted changes in src/main.ts and 3 more",
      detail: null,
      actions: [],
    },
    {
      scope: "floor",
      key: "openai",
      project: null,
      text: "on break  openai [plus]",
      detail: "on break until 16:00",
      actions: [],
    },
  ],
  meters: [
    {
      account: "anthropic",
      plan: null,
      unreadable: null,
      windows: [
        { window: "five_hour", usedPercent: 6, resetsAt: null },
        { window: "seven_day", usedPercent: 52, resetsAt: null },
      ],
    },
    {
      account: "openai",
      plan: "plus",
      unreadable: null,
      windows: [
        { window: "five_hour", usedPercent: 88, resetsAt: null },
        { window: "seven_day", usedPercent: 31, resetsAt: null },
      ],
    },
    {
      account: "opencode",
      plan: null,
      unreadable: "no usage endpoint",
      windows: [],
    },
  ],
  heavy: {
    slots: 2,
    running: [
      {
        slot: 1,
        pid: 5100,
        cwd: "/work/atlas",
        command: "scripts/verify",
        label: "atlas-verify",
        since: "2026-12-12T14:50:00.000Z",
      },
    ],
    waiting: [
      {
        pid: 5200,
        cwd: "/work/ember",
        command: "bun run test",
        label: null,
        since: "2026-12-12T14:52:00.000Z",
      },
    ],
    commands: [],
  },
};

/** The floor and HUD use the same fleet. These terminals stand in for hc. */
export const floorFixture = {
  factory,
  selection: { _tag: "Task", id: selectedTask.key, project: selectedTask.project },
  terminals: Object.fromEntries(
    PROJECTS.slice(0, 10).map((project, index) => {
      const address = `shot-host/t${index + 1}`;
      return [
        address,
        { address, cols: 80, rows: 24, cwd: `/work/${project}`, name: `${project} shell` },
      ];
    }),
  ),
};

const event = (
  id: number,
  at: string,
  kind: FleetEvent["kind"],
  task: string,
  project: string,
  text: string,
): FleetEvent => ({
  id,
  at: `2026-12-12T${at}:00.000Z`,
  kind,
  subject: { task, project, terminal: null },
  text,
});

/** The fleet's events, oldest first, written as foreman writes them (`run-step.ts`). */
export const events: ReadonlyArray<FleetEvent> = [
  event(1, "11:39", "dispatched", "ts-f66b06", "fjord", "to codex-sol at review"),
  event(2, "11:45", "dispatched", "ts-f66b06", "fjord", "to fable at review"),
  event(3, "11:48", "decided", "ts-f66b06", "fjord", "fable at review named returned"),
  event(
    4,
    "11:48",
    "parked",
    "ts-b22d02",
    "beacon",
    "the block it waits at has no rung left that has not failed it",
  ),
  event(5, "12:09", "landed", "ts-d44f04", "delta-ui", "its work is in its target"),
  event(6, "12:15", "dispatched", "ts-e55a05", "ember", "to opus at author"),
  event(7, "12:26", "decided", "ts-e55a05", "ember", "opus at author named done"),
  event(8, "12:27", "returned", "ts-c33e03", "cartograph", "the merge broke verification"),
  event(9, "12:40", "wall", "ts-c33e03", "cartograph", "sonnet at author stopped on a usage wall"),
  event(10, "13:10", "dispatched", "ts-a11c01", "atlas", "to opus at author"),
  event(11, "14:33", "dispatched", "ts-e55a05", "ember", "to fable at review"),
  event(12, "14:55", "decided", "ts-e55a05", "ember", "fable at review named approved"),
];

/** The policy: three slots and no queued work. */
export const policy: Policy = { ...DEFAULT_POLICY, slots: 3 };

/** The terminals that wait for the operator, `since` minutes before `now`. */
export const waiting = (now: number): ReadonlyArray<WaitingTerminal> => [
  {
    address: "w1:harbor-shell",
    urgency: "blocked",
    title: "harbor: asks whether to overwrite the generated client in src/api",
    since: now - 34 * 60_000,
  },
  {
    address: "w1:lumen-claude",
    urgency: "done",
    title: "lumen: finished",
    since: now - 6 * 60_000,
  },
];

