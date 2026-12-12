/**
 * The fleet as other programs read it: one projection of a reading, printed by
 * `foreman status --json` and written to `state.json` by the host that runs
 * `foreman serve` after every reading.
 *
 * A view, not a memory. Nothing in foreman reads the file back, so a restart
 * loses nothing by overwriting it, and a reader that finds it stale is told so
 * by `observedAt`. The herdr-app Foreman pane is the reader it is shaped for: plain
 * JavaScript that cannot share these types, which is why the shape carries a
 * `version` and is encoded through a schema rather than whatever
 * `JSON.stringify` makes of the state.
 */
import { accountView } from "./account.ts";
import { DateTime, Effect, FileSystem, Option, Path, Schema as S } from "effect";
import { EMPTY_FLEET, type FleetState } from "./dispatcher/index.ts";
import type { EpicProgress, Item } from "./records.ts";
import type { Placement } from "./pipeline.ts";
import { terminalOf } from "./fleet.ts";
import { columnOf, recentlyLanded } from "./board.ts";
import { gatedSteps, modesOf } from "./pipeline-graph.ts";
import type { GraphView } from "./pipeline-graph-view.ts";
import { modeOf, stepModesFor, trackerOf } from "./policy.ts";
import { commandName, type ViewName } from "./view-names.ts";
import { actionsFor, pullRequestView, queueRows, rowsForView, type ColumnRow } from "./view.ts";
import {
  DispatcherStatus,
  PUBLISHED_VERSION,
  PUBLISHED_VIEWS,
  Published,
  PublishedPlacement,
  PublishedRow,
} from "./published-schema.ts";

/** The status of a dispatcher that is running, read off its last reading's policy. */
export const statusOf = (state: FleetState): DispatcherStatus => ({ state: modeOf(state.policy) });

/** Every row of every view, with the commands each takes. */
export const publishedOf = (
  state: FleetState,
  dispatcher: Option.Option<DispatcherStatus>,
): Published => {
  const gatedOf = (project: string): Pick<GraphView, "steps" | "heldSteps"> => {
    const found = state.pipelines.get(project);
    return found?._tag === "Runs"
      ? gatedSteps(found.pipeline, state.policy, project)
      : { steps: [], heldSteps: [] };
  };
  const asksYou = new Set([...state.asks, ...state.decisions].map(({ task }) => task.id));
  return {
    version: PUBLISHED_VERSION,
    dispatcher: Option.getOrNull(dispatcher),
    policy: state.policy,
    policyError: state.policyError ?? null,
    observedAt: state.observedAt === undefined ? null : DateTime.formatIso(state.observedAt),
    availableMemory: state.availableMemory ?? null,
    power: state.power ?? null,
    // A registered project whose checkout is missing is held and has no
    // `Project`, but it keeps its line on the floor, where its held row says why.
    projects: [
      ...state.projects.map(({ name, directory }) => ({ name, directory })),
      ...state.held.flatMap((held) => {
        const directory = state.policy.projects[held.project]?.checkout;
        return held.reason === "missing" && directory !== undefined
          ? [{ name: held.project, directory }]
          : [];
      }),
    ].map(({ name, directory }) => ({
      name,
      directory,
      heldSteps: gatedOf(name).heldSteps,
      tracker: trackerOf(state.policy, name),
      repo: state.repos.get(name) ?? null,
      unreachable:
        state.held.find((held) => held.project === name && held.reason === "unreachable")?.detail ??
        null,
      steps: stepModesFor(state.policy, name),
    })),
    accounts: state.providers.map((account) => ({
      account: account.account,
      vendor: accountView(account.spends).vendor,
      login: accountView(account.spends).login,
      plan: account.plan ?? null,
      unreadable: account.unreadable ?? null,
      windows: account.allowances.map(({ window, usedPercent, resetsAt }) => ({
        window,
        usedPercent,
        resetsAt: resetsAt === undefined ? null : resetsAt.toISOString(),
      })),
      onBreak:
        account.onBreak === undefined
          ? null
          : {
              until: account.onBreak.until.toISOString(),
              windows: account.onBreak.windows.map((over) => ({
                ...over,
                until: over.until.toISOString(),
              })),
            },
      rungs: account.rungs,
      reviewers: account.reviewers,
    })),
    starved: state.starved.map(({ project, node, accounts }) => ({
      project,
      node,
      accounts: [...accounts],
    })),
    rows: PUBLISHED_VIEWS.flatMap((view) =>
      rowsForView(view, state).map(publishedRow(view, state)),
    ),
    placements: state.placed.flatMap(({ task, placement }) =>
      placement._tag === "Outside"
        ? []
        : [
            {
              key: task.id,
              label: task.title,
              project: task.project,
              parent: Option.getOrNull(task.parent),
              ...placementOf(placement),
              column: columnOf(task, placement, asksYou.has(task.id)),
              ...linksOf(state, task.id),
              modes: modesOf(state.policy, state.scopeChains, task, gatedOf(task.project).steps),
              terminal:
                terminalOf(
                  state.workers.find((worker) => worker.task === task.id),
                  placement._tag === "At" && placement.node.kind === "agent"
                    ? placement.node.role
                    : undefined,
                ) ?? null,
              startedAt: openStart(task.runs),
              runs: task.runs.map((run) => ({
                node: Option.getOrNull(run.node),
                role: run.role,
                rung: Option.getOrNull(run.rung),
                open: run.open,
                ending: Option.getOrNull(run.ending),
              })),
            },
          ],
    ),
    stopped: [...state.pipelines].flatMap(([project, found]) =>
      found._tag === "Stopped" ? [{ project, problems: [...found.problems] }] : [],
    ),
    landed:
      state.observedAt === undefined
        ? []
        : recentlyLanded(state.landed, state.observedAt).map((item) => ({
            key: item.id,
            label: item.title,
            project: item.project,
            parent: Option.getOrNull(item.parent),
            landedAt: item.lastActivityAt.toISOString(),
          })),
    epics: state.epics.map(({ epic, children }) => ({
      key: epic.id,
      label: epic.title,
      project: epic.project,
      done: children.filter((child) => child.status === "done").length,
      total: children.length,
    })),
  };
};

/** The dashboard row for one task, including its exact display and actions. */
export const taskRowOf = (state: FleetState, task: string) => {
  const views = PUBLISHED_VIEWS.flatMap((view) =>
    rowsForView(view, state).map((row) => ({ view, row })),
  );
  const found = views.find(
    ({ row }) => row.task?.id === task || row.ready?.id === task || row.ask?.task.id === task,
  );
  const queued =
    found ??
    queueRows(state.queue, state.epics)
      .map((row) => ({ view: "queue" as const, row }))
      .find(({ row }) => row.ready?.id === task);
  if (queued === undefined) return undefined;
  const published = publishedRow(queued.view, state)(queued.row);
  return {
    column: queued.row.column,
    label: published.label,
    detail: published.detail,
    actions: published.actions,
    ask: queued.row.ask,
  };
};

const placementOf = (
  placement: Exclude<Placement, { readonly _tag: "Outside" }>,
): Pick<PublishedPlacement, "node" | "stands" | "via" | "state" | "gates"> => {
  switch (placement._tag) {
    case "Parked":
      return {
        node: placement.node,
        stands: placement.node,
        via: null,
        state: "parked",
        gates: [],
      };
    case "ExitGone":
      return { node: placement.node, stands: placement.node, via: null, state: "gone", gates: [] };
    case "Idle":
      return { node: placement.node, stands: placement.node, via: null, state: "idle", gates: [] };
    case "At":
      return {
        node: placement.node.id,
        stands: placement.stands,
        via: placement.via,
        state: placement.state,
        gates: placement.gates.map(({ id, step }) => ({ id, step })),
      };
  }
};

/**
 * One row as a reader sees it, with the commands it takes. `foreman queue`
 * prints these too, from no reading, so its rows carry no links.
 */
export const publishedRow =
  (view: ViewName, state: FleetState | undefined) =>
  (row: ColumnRow): PublishedRow => ({
    view,
    key: row.key,
    label: row.label,
    detail: row.detail ?? null,
    project: row.project ?? row.task?.project ?? row.ready?.project ?? null,
    parent: Option.getOrNull(row.task?.parent ?? row.ready?.parent ?? Option.none()),
    epic: row.task?.type === "epic",
    actions: actionsFor(row.column, row).map(commandName),
    ...(state === undefined
      ? { url: null, pr: null }
      : linksOf(state, row.task?.id ?? row.ready?.id ?? row.key)),
  });

const linksOf = (state: FleetState, task: string): Pick<PublishedRow, "url" | "pr"> => {
  const pr = pullRequestView(state, task);
  return {
    url: state.urls.get(task) ?? null,
    pr: pr === undefined ? null : { ...pr, checks: pr.checks ?? null, waiting: pr.waiting ?? null },
  };
};

/** The queue as a reader sees it, each epic before its first task: what `foreman queue --json` prints. */
export const publishedQueue = (
  queue: ReadonlyArray<Item>,
  epics: ReadonlyArray<EpicProgress>,
): ReadonlyArray<PublishedRow> => queueRows(queue, epics).map(publishedRow("queue", undefined));
/** An action as a command line writes it: `takeOver` is `take-over`. */
/**
 * Replaces the published file whole.
 *
 * Written to a dot-file in the same folder and renamed over, so a reader never
 * sees half a file: rename is atomic only within one filesystem, and a watcher
 * of the folder is told about the dot-file too, which is why it is hidden.
 */
export const writePublished = (path: string, published: Published) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const text = `${JSON.stringify(yield* S.encodeEffect(Published)(published))}\n`;
    const temporary = paths.join(paths.dirname(path), `.${paths.basename(path)}.tmp`);
    yield* fs.makeDirectory(paths.dirname(path), { recursive: true });
    yield* fs.writeFileString(temporary, text);
    yield* fs.rename(temporary, path);
  });

/**
 * The reading `path` last held, else the empty one `publishedOf` makes before
 * a dispatcher has read anything. A file that is absent, unreadable, or in
 * another version's shape is the empty reading too.
 *
 * Serve seeds its readings with this, so a front end that connects while the
 * first tick of a new process is still reading shows the last reading, aged by
 * its own `observedAt`, instead of an empty fleet. It is a display: a reading
 * drives no decision, because the world is what the dispatcher reads.
 */
export const lastPublished = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path);
    return yield* S.decodeUnknownEffect(S.fromJsonString(Published))(text);
  }).pipe(Effect.orElseSucceed(() => publishedOf(EMPTY_FLEET, Option.none())));

/** ISO start of the task's latest open run that kept a start, or null. */
const openStart = (runs: Item["runs"]): string | null => {
  const run = runs.findLast((candidate) => candidate.open && Option.isSome(candidate.startedAt));
  return run === undefined
    ? null
    : Option.match(run.startedAt, { onNone: () => null, onSome: (at) => at.toISOString() });
};
