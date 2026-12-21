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
import { protectedHoldOf } from "./protected-hold.ts";
import { accountView } from "./account.ts";
import { holdLabel } from "./format.ts";
import { DateTime, Effect, FileSystem, Option, Path, Schema as S } from "effect";
import { EMPTY_FLEET, isLive, type FleetState } from "./dispatcher/index.ts";
import type { Step } from "./dispatcher/steps.ts";
import type { EpicProgress, Item } from "./records.ts";
import type { Placement } from "./pipeline.ts";
import { terminalOf } from "./fleet.ts";
import { columnOf, recentlyLanded } from "./board.ts";
import { modeOf, trackerOf } from "./policy.ts";
import { commandName, type ViewName } from "./view-names.ts";
import { actionsFor, pullRequestView, queueRows, rowsForView, type ColumnRow } from "./view.ts";
import {
  DispatcherStatus,
  PUBLISHED_VERSION,
  PUBLISHED_VIEWS,
  Published,
  PublishedPlacement,
  PublishedRow,
  type PublishedStep,
  type BlockStage,
  type Stage,
} from "./published-schema.ts";

/** The status of a dispatcher that is running, read off its last reading's policy. */
export const statusOf = (state: FleetState): DispatcherStatus => ({ state: modeOf(state.policy) });

/** Every row of every view, with the commands each takes. */
export const publishedOf = (
  state: FleetState,
  dispatcher: Option.Option<DispatcherStatus>,
): Published => {
  const decisionIds = new Set(state.decisions.map(({ task }) => task.id));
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
      tracker: trackerOf(state.policy, name),
      repo: state.repos.get(name) ?? null,
      unreachable:
        state.held.find((held) => held.project === name && held.reason === "unreachable")?.detail ??
        null,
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
      holds: account.holds.map((hold) => ({
        label: holdLabel(hold),
        until: hold.until.toISOString(),
        wall: hold.wall,
        rungs: hold.rungs,
        reviewers: hold.reviewers,
      })),
      rungs: account.rungs,
      reviewers: account.reviewers,
    })),
    agents: state.workers.flatMap((worker) =>
      [...worker.roles].flatMap(([role, pane]) =>
        isLive(pane) ? [{ task: worker.task, role }] : [],
      ),
    ),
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
              column: columnOf(task, placement, decisionIds.has(task.id)),
              stage: placement._tag === "At" ? stageOf(placement.node) : null,
              handedBy: handedBy(state, task.project, placement),
              step: stepOf(state.steps.get(task.id)),
              ...linksOf(state, task.id),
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
  const found = views.find(({ row }) => row.task?.id === task || row.ready?.id === task);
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
  };
};

/** The stage of the block that handed a task on to where it waits (`handedBy` on a placement). */
const handedBy = (state: FleetState, project: string, placement: Placement): Stage | null => {
  if (placement._tag !== "At" || placement.handedBy === null) return null;
  const found = state.pipelines.get(project);
  const node =
    found?._tag === "Runs"
      ? found.pipeline.nodes.find((candidate) => candidate.id === placement.handedBy)
      : undefined;
  switch (node?.kind) {
    case "source":
      return "queue";
    case "agent":
    case "command":
    case "land":
    case "done":
      return stageOf(node);
    default:
      return null;
  }
};

/** The stage a work block belongs to (`BLOCK_STAGES`). */
const stageOf = (node: Extract<Placement, { readonly _tag: "At" }>["node"]): BlockStage => {
  switch (node.kind) {
    case "agent":
      return node.role;
    case "command":
      return "proof";
    case "land":
    case "done":
      return "landing";
  }
};

const stepOf = (step: Step | undefined): PublishedStep | null => {
  if (step === undefined) return null;
  switch (step._tag) {
    case "Moves":
      return { _tag: "moves" };
    case "NoPower":
      return {
        _tag: "no-power",
        accounts: [...step.accounts],
        freeAt: step.freeAt?.toISOString() ?? null,
      };
    case "Held":
      return { _tag: "held", why: step.why };
  }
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
  (row: ColumnRow): PublishedRow => {
    const hold = protectedHoldOf(row.ready?.parked);
    return {
      view,
      key: row.key,
      label: row.label,
      detail: row.detail ?? null,
      project: row.project ?? row.task?.project ?? row.ready?.project ?? null,
      parent: Option.getOrNull(row.task?.parent ?? row.ready?.parent ?? Option.none()),
      epic: row.task?.type === "epic",
      actions: actionsFor(row.column, row).map(commandName),
      queued: null,
      ...(hold === undefined ? {} : { protectedHold: hold.id }),
      ...(state === undefined
        ? { url: null, pr: null }
        : linksOf(state, row.task?.id ?? row.ready?.id ?? row.key)),
    };
  };

const linksOf = (state: FleetState, task: string): Pick<PublishedRow, "url" | "pr"> => {
  const pr = pullRequestView(state, task);
  return {
    url: state.urls.get(task) ?? null,
    pr: pr === undefined ? null : { ...pr, checks: pr.checks ?? null, waiting: pr.waiting ?? null },
  };
};

/**
 * The queue as a reader sees it, each epic before its first task: what `foreman queue --json` prints.
 * `workQueue` is the policy's work queue in the operator's order; a row whose key is in it carries its place.
 */
export const publishedQueue = (
  queue: ReadonlyArray<Item>,
  epics: ReadonlyArray<EpicProgress>,
  workQueue: ReadonlyArray<string>,
): ReadonlyArray<PublishedRow> =>
  queueRows(queue, epics).map((row) => {
    const place = workQueue.indexOf(row.key);
    return {
      ...publishedRow("queue", undefined)(row),
      queued: place === -1 ? null : place + 1,
    };
  });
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
  readPublished(path).pipe(Effect.orElseSucceed(() => publishedOf(EMPTY_FLEET, Option.none())));

/** The reading file at `path`, decoded; fails when it is missing or unreadable. */
export const readPublished = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path);
    return yield* S.decodeUnknownEffect(S.fromJsonString(Published))(text);
  });

/** ISO start of the task's latest open run that kept a start, or null. */
const openStart = (runs: Item["runs"]): string | null => {
  const run = runs.findLast((candidate) => candidate.open && Option.isSome(candidate.startedAt));
  return run === undefined
    ? null
    : Option.match(run.startedAt, { onNone: () => null, onSome: (at) => at.toISOString() });
};
