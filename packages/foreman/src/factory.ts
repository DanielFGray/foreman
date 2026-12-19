/**
 * The factory a front end draws (`factory-view.ts`): a reading, plus the
 * tasks a blocker holds, which a reading leaves out because the dispatcher
 * never places them. `factoryOf` is the pure rule; `blockedTasks` reads the
 * held tasks from each project's tracker.
 */
import { Effect, Option } from "effect";
import type { Dependency } from "tasks/graph";
import type { Item } from "tasks";
import { placeGraph } from "./pipeline-graph.ts";
import { FINISHED } from "./pipeline-graph-view.ts";
import type { Published } from "./published-schema.ts";
import type { HeavyView } from "./heavy-view.ts";
import type { HudView } from "./hud-view.ts";
import { Tracker } from "./tracker.ts";
import type { ChangesSummary } from "./task-changes-view.ts";
import {
  FACTORY_LANES,
  type FactoryAlert,
  type FactoryBlocker,
  type FactoryBox,
  type FactoryLane,
  type Stall,
  type FactoryLink,
  type FactoryToken,
  type FactoryView,
} from "./factory-view.ts";

/** An open task that waits for at least one unfinished task. */
export interface BlockedTask {
  readonly key: string;
  readonly label: string;
  readonly project: string;
  readonly parent: string | null;
  readonly waitsFor: ReadonlyArray<FactoryBlocker>;
}

/**
 * The factory of a reading. Each registered project is a box. A task that
 * waits for an unfinished task of an unregistered project shows that only in
 * its own `waitsFor`: the other project gets no box. A blocked task the
 * reading also places stands where it is placed.
 */
/**
 * Whether two factory values say the same thing. `observedAt` moves with every
 * tick, so counting it would make an unchanged fleet send a whole value (about
 * 400 KB) each time the dispatcher looks; the stream sends a value only when
 * this says it differs from the last one sent.
 */
export const sameFactory = (a: FactoryView, b: FactoryView): boolean =>
  JSON.stringify({ ...a, observedAt: null }) === JSON.stringify({ ...b, observedAt: null });

export const factoryOf = (
  reading: Published,
  blocked: ReadonlyArray<BlockedTask>,
  heavy: Omit<HeavyView, "slots"> = { running: [], waiting: [], commands: [] },
  changes: ReadonlyMap<string, ChangesSummary> = new Map(),
): FactoryView => {
  const actionsOf = new Map<string, ReadonlyArray<string>>();
  for (const row of reading.rows) {
    actionsOf.set(row.key, [...new Set([...(actionsOf.get(row.key) ?? []), ...row.actions])]);
  }
  const placed = new Set(reading.placements.map((placement) => placement.key));
  const tokens: ReadonlyArray<FactoryToken> = [
    ...blocked
      .filter((task) => !placed.has(task.key))
      .map((task): FactoryToken => ({
        ...task,
        waitsFor: [...task.waitsFor],
        lane: "blocked",
        state: "blocked",
        node: null,
        via: null,
        actions: actionsOf.get(task.key) ?? [],
        url: null,
        terminal: null,
        startedAt: null,
        changes: null,
      })),
    ...reading.placements.map((placement): FactoryToken => ({
      key: placement.key,
      label: placement.label,
      project: placement.project,
      parent: placement.parent,
      lane: placement.column,
      state: placement.state,
      node: placement.stands,
      via: placement.via,
      waitsFor: [],
      actions: actionsOf.get(placement.key) ?? [],
      url: placement.url,
      terminal: placement.terminal,
      startedAt: placement.startedAt,
      changes: changes.get(placement.key) ?? null,
    })),
    ...reading.landed.map((task): FactoryToken => ({
      ...task,
      lane: "landed",
      state: "landed",
      node: null,
      via: null,
      waitsFor: [],
      actions: actionsOf.get(task.key) ?? [],
      url: null,
      terminal: null,
      startedAt: null,
      changes: null,
    })),
  ];
  const projects = reading.projects.map((project) => project.name);
  const links = linksOf(tokens).filter(
    (link) => projects.includes(link.from) && projects.includes(link.to),
  );
  const placedBoxes = placeGraph(
    projects.map((project) => ({ id: project, priority: 0, parent: null })),
    links.map((link): Dependency => ({ item: link.from, dependsOn: link.to })),
  );
  const boxes = placedBoxes.map(({ id: project, column, row }): FactoryBox => ({
    project,
    column,
    row,
    directory: reading.projects.find((found) => found.name === project)?.directory ?? "",
    stopped: [...(reading.stopped.find((stop) => stop.project === project)?.problems ?? [])],
    unreachable: reading.projects.find((found) => found.name === project)?.unreachable ?? null,
    tokens: tokens.filter((token) => token.project === project),
    stalls: stallsOf(
      reading.starved.filter((block) => block.project === project),
      tokens.filter((token) => token.project === project),
    ),
  }));
  return {
    observedAt: reading.observedAt,
    dispatcher: reading.dispatcher,
    paused: reading.policy.paused,
    slots: reading.policy.slots,
    running: runningOf(reading),
    availableMemory: reading.availableMemory,
    power: reading.power,
    lanes: [...FACTORY_LANES],
    boxes,
    links,
    alerts: alertsOf(reading, new Set(tokens.map((token) => token.key))),
    meters: reading.accounts.map(({ account, plan, unreadable, windows }) => ({
      account,
      plan,
      unreadable,
      windows: [...windows],
    })),
    heavy: { ...heavy, slots: reading.policy.heavy.slots },
  };
};

/**
 * Each stage's stall (`Stall`), from the project's starved blocks and its
 * tokens' lanes. The board's review lane covers reviews, checks and landings.
 */
const stallsOf = (
  starved: ReadonlyArray<Published["starved"][number]>,
  tokens: ReadonlyArray<FactoryToken>,
): FactoryBox["stalls"] => {
  const author = stageStall(starved, "author", tokens, AUTHOR_LANES);
  const atQueue = tokens.some((token) => token.lane === "queue");
  const queue: Stall = !atQueue
    ? { _tag: "no-input" }
    : author._tag === "no-power"
      ? { _tag: "output-full", waitsOn: "author" }
      : { _tag: "working" };
  return { queue, author, review: stageStall(starved, "review", tokens, REVIEW_LANES) };
};

/**
 * An agent stage's stall, first rule that holds: a starved block of its role
 * stops it; no task in its lanes leaves it idle; otherwise it is working.
 */
const stageStall = (
  starved: ReadonlyArray<Published["starved"][number]>,
  role: "author" | "review",
  tokens: ReadonlyArray<FactoryToken>,
  lanes: ReadonlySet<FactoryLane>,
): Stall => {
  const block = starved.find((found) => found.role === role);
  if (block !== undefined) {
    return { _tag: "no-power", accounts: [...block.accounts], freeAt: block.freeAt };
  }
  return tokens.some((token) => lanes.has(token.lane)) ? { _tag: "working" } : { _tag: "no-input" };
};

const AUTHOR_LANES: ReadonlySet<FactoryLane> = new Set(["queue", "authoring", "fixing"]);
const REVIEW_LANES: ReadonlySet<FactoryLane> = new Set(["review"]);

/**
 * The heads-up view of a reading: the fleet's state, its alerts, its running
 * agents against slots, and the machine. Counted by the same rules as
 * `factoryOf`, so the window bar and the floor agree.
 */
export const hudOf = (reading: Published): HudView => {
  const projects = new Set(reading.projects.map((project) => project.name));
  return {
    dispatcher: reading.dispatcher,
    running: runningOf(reading),
    slots: reading.policy.slots,
    alerts: alertsOf(reading, new Set()).length,
    taskTerminals: reading.placements.flatMap((placement) =>
      placement.terminal !== null && projects.has(placement.project) ? [placement.terminal] : [],
    ),
    availableMemory: reading.availableMemory,
    machine: reading.power?.machine ?? null,
  };
};

// Agents in a terminal, as the slots count them. A task claimed by hand or by
// another session also places as running, but holds no slot.
const runningOf = (reading: Published): number =>
  reading.placements.filter(
    (placement) => placement.state === "running" && placement.terminal !== null,
  ).length;

/**
 * Each open task of `projects` that waits for an unfinished task, in any
 * project. A tracker that does not answer gives no blocked tasks for its
 * project: the reading already names it unreachable, and the factory alerts.
 */
export const blockedTasks = (projects: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const found = yield* Effect.forEach(projects, (project) =>
      blockedIn(tracker, project).pipe(
        Effect.catchTag("TrackerError", () => Effect.succeed([] as ReadonlyArray<BlockedTask>)),
      ),
    );
    return found.flat();
  });

const blockedIn = (tracker: Tracker["Service"], project: string) =>
  Effect.gen(function* () {
    const open = (yield* tracker.list({ project, status: "open" })).filter(
      (item) => item.type === "task",
    );
    const ids = new Set(open.map((item) => item.id));
    const edges = (yield* tracker.dependencies(project)).filter((edge) => ids.has(edge.item));
    // An outside blocker is read from its edge: its tracker has no id to look up here.
    const blockers = new Map<string, Item>();
    const inside = new Set(
      edges.filter((edge) => edge.outside === undefined).map((edge) => edge.dependsOn),
    );
    for (const id of inside) {
      const item = yield* tracker.lookup(id);
      if (Option.isSome(item)) blockers.set(id, item.value);
    }
    return open.flatMap((item): ReadonlyArray<BlockedTask> => {
      const waitsFor = edges.flatMap((edge): ReadonlyArray<FactoryBlocker> => {
        if (edge.item !== item.id) return [];
        if (edge.outside !== undefined) {
          return FINISHED.has(edge.outside.status)
            ? []
            : [
                {
                  key: edge.dependsOn,
                  label: edge.dependsOn,
                  project: edge.outside.project,
                  status: edge.outside.status,
                },
              ];
        }
        const blocker = blockers.get(edge.dependsOn);
        return blocker === undefined || FINISHED.has(blocker.status)
          ? []
          : [
              {
                key: blocker.id,
                label: blocker.title,
                project: blocker.project,
                status: blocker.status,
              },
            ];
      });
      return waitsFor.length === 0
        ? []
        : [
            {
              key: item.id,
              label: item.title,
              project: item.project,
              parent: Option.getOrNull(item.parent),
              waitsFor,
            },
          ];
    });
  });

/** One link per pair of projects, counting the tasks of `from` that wait for `to`. */
const linksOf = (tokens: ReadonlyArray<FactoryToken>): ReadonlyArray<FactoryLink> => {
  const counts = new Map<string, FactoryLink>();
  for (const token of tokens) {
    for (const to of new Set(token.waitsFor.map((blocker) => blocker.project))) {
      if (to === token.project) continue;
      const id = JSON.stringify([token.project, to]);
      const count = (counts.get(id)?.count ?? 0) + 1;
      counts.set(id, { from: token.project, to, count });
    }
  }
  return [...counts.values()];
};

/**
 * What needs the operator: a dispatcher that failed, a policy file it could
 * not read, each stopped pipeline and unreachable tracker (which its box also
 * marks), and the dispatcher's attention rows.
 */
const alertsOf = (
  reading: Published,
  tokenKeys: ReadonlySet<string>,
): ReadonlyArray<FactoryAlert> => [
  ...(reading.dispatcher?.state === "failed"
    ? [alert(null, "the dispatcher stopped", reading.dispatcher.detail)]
    : []),
  ...(reading.policyError === null
    ? []
    : [alert(null, "the policy file cannot be read", reading.policyError)]),
  ...reading.stopped.map((stop) =>
    alert(stop.project, `${stop.project}: its pipeline cannot run`, stop.problems.join("; ")),
  ),
  ...reading.projects.flatMap((project) =>
    project.unreachable === null
      ? []
      : [alert(project.name, `${project.name}: its tracker does not answer`, project.unreachable)],
  ),
  ...reading.rows
    .filter((row) => row.view === "attention")
    .map((row): FactoryAlert => ({
      scope: attentionScope(row, tokenKeys),
      key: row.key,
      project: row.project,
      text: row.label,
      detail: row.detail,
      actions: [...row.actions],
      ...(row.protectedHold === undefined ? {} : { protectedHold: row.protectedHold }),
    })),
];

/**
 * Where an attention row shows: on its token when the key is one on the
 * floor, on its project's line when the row is keyed by the project it names
 * (a held project: its actions take the project), and in the
 * panel alone otherwise (a spent account, a task the floor does not draw).
 */
const attentionScope = (
  row: Published["rows"][number],
  tokenKeys: ReadonlySet<string>,
): FactoryAlert["scope"] =>
  tokenKeys.has(row.key)
    ? "task"
    : row.project !== null && row.key === row.project
      ? "line"
      : "floor";

const alert = (project: string | null, text: string, detail: string): FactoryAlert => ({
  scope: project === null ? "floor" : "line",
  key: null,
  project,
  text,
  detail,
  actions: [],
});
