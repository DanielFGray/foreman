import { Option } from "effect";
import { authoredBy, reviewedBy, roleAtWork } from "../lap.ts";
import { authoredOn, reviewRun, withRuns } from "../task-fixture.ts";
import type { AgentRole, Worker, WorkerState } from "../fleet.ts";
import type { Item, TaskStatus } from "../records.ts";
import type { Owned } from "./model.ts";
import { EXAMPLE_PIPELINES } from "../pipeline-fixture.ts";

export const task = (
  id: string,
  labels: ReadonlyArray<string>,
  status: TaskStatus = "in_progress",
  priority = 1,
  project = "foreman",
): Item => ({
  id,
  title: `Task ${id}`,
  status,
  project,
  type: "task",
  priority,
  labels,
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(),
  closedAt: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
});

/** A task in review whose reviewer approved the tip, and whose run settle has closed. */
export const approvedTask = (id: string, status: TaskStatus = "in_progress"): Item =>
  withRuns(
    authoredOn(task(id, [], status), "opencode", true),
    [reviewRun("claude", { ending: "approved", commit: "c1", open: false })],
    "c1",
  );

/** A task whose reviewer named `approved` on the tip, with its run still open. */
export const namedApproval = (id: string): Item =>
  withRuns(
    authoredOn(task(id, [], "in_progress"), "opencode", true),
    [reviewRun("claude", { ending: "approved", commit: "c1" })],
    "c1",
  );

/** A task in review with a reviewer dispatched and no verdict yet. */
export const underReview = (id: string, status: TaskStatus = "in_progress"): Item =>
  withRuns(authoredOn(task(id, [], status), "opencode", true), [reviewRun("claude")]);

export const worker = (state: WorkerState, id = "ts-123456"): Worker => ({
  task: id,
  directory: "/tmp/worktree",
  repository: "/checkout/project",
  worktree: "/tmp/worktree",
  state,
  since: undefined,
  owner: "foreman",
  roles: new Map([
    ["author", { state: "settled", since: undefined }],
    ["review", { state, since: undefined }],
  ]),
});

export const active = (task: Item, worker: Worker | undefined) => ({
  task,
  worker,
  kind: roleAtWork(task) === "review" ? reviewedBy(task) : authoredBy(task),
});

export const owned = (
  id: string,
  status: TaskStatus,
  labels: ReadonlyArray<string>,
  roles: ReadonlyArray<AgentRole> = [],
  reviewer: string | undefined = undefined,
): Owned => {
  const item = withRuns(
    authoredOn(task(id, labels, status), "opencode"),
    reviewer ? [reviewRun(reviewer)] : [],
  );
  return {
    task: item,
    worker: {
      ...worker("gone", id),
      roles: new Map(roles.map((role) => [role, { state: "settled" as const, since: undefined }])),
    },
    kind: roleAtWork(item) === "review" ? reviewedBy(item) : authoredBy(item),
  };
};

/** Every task in these tests is in project "foreman", which runs an example pipeline. */
export const PROJECT_PIPELINES = new Map([
  ["foreman", { _tag: "Runs" as const, pipeline: EXAMPLE_PIPELINES.worktree, drawn: false }],
]);
