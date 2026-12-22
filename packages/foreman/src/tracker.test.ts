import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Exit, Option } from "effect";
import { Tasks, type Item } from "tasks";
import { DEFAULT_POLICY, setProjectTracker, type Policy } from "./policy.ts";
import { ScratchStore } from "./scratch-store.ts";
import { type Adapter, defineAdapter, routeByProject, TasksTracker } from "./tracker.ts";
import { TrackerError } from "./errors.ts";

const item = (id: string, project: string) => ({ id, project }) as unknown as Item;

/** A tracker that records each call it answers and serves `items`. */
const recording = (name: string, calls: Array<string>, items: ReadonlyArray<Item>) => {
  const note = (call: string) => Effect.sync(() => void calls.push(`${name} ${call}`));
  return defineAdapter({
    refresh: (project) => note(`refresh ${project}`),
    lookup: (task) => note(`lookup ${task}`).pipe(Effect.as(Option.none())),
    list: (filter) => note(`list ${JSON.stringify(filter)}`).pipe(Effect.as(items)),
    openOrClosedSince: (project, since) =>
      note(`openOrClosedSince ${project} ${since.toISOString()}`).pipe(Effect.as(items)),
    labeled: (project, label) =>
      note(`labeled ${project} ${label}`).pipe(
        Effect.as(items.filter((item) => item.project === project && item.labels.includes(label))),
      ),
    dependencies: (project) => note(`dependencies ${project}`).pipe(Effect.as([])),
    ready: (project) => note(`ready ${project}`).pipe(Effect.as(items)),
    blocked: (task) => note(`blocked ${task}`).pipe(Effect.as(false)),
    logs: (task) => note(`logs ${task}`).pipe(Effect.as([])),
    recentLogs: (task) => note(`recentLogs ${task}`).pipe(Effect.as([])),
    add: (task) => note(`add ${task.project}`).pipe(Effect.as("new")),
    blocks: (first, second) => note(`blocks ${first} ${second}`),
    claim: (task) => note(`claim ${task}`),
    reopen: (task) => note(`reopen ${task}`),
    complete: (task) => note(`complete ${task}`),
    cancel: (task) => note(`cancel ${task}`),
    label: (task, label) => note(`label ${task} ${label}`),
    unlabel: (task, label) => note(`unlabel ${task} ${label}`),
    relabel: (task) => note(`relabel ${task}`).pipe(Effect.as([])),
    log: (task) => note(`log ${task}`),
    url: (task) => note(`url ${task}`).pipe(Effect.as(Option.none())),
  });
};

const failing = defineAdapter(
  Object.fromEntries(
    [
      "refresh",
      "lookup",
      "list",
      "openOrClosedSince",
      "labeled",
      "dependencies",
      "ready",
      "logs",
      "add",
      "blocks",
      "claim",
      "reopen",
      "complete",
      "label",
      "unlabel",
      "relabel",
      "log",
      "url",
    ].map((method) => [
      method,
      () =>
        Effect.fail(new TrackerError({ command: "github tracker", detail: "adapter not built" })),
    ]),
  ) as unknown as Adapter,
);

const world = (policy: Policy, github: Adapter | "recording" = "recording") => {
  const calls: Array<string> = [];
  let reads = 0;
  const tasksItems = [item("ts-1", "alpha"), item("ts-2", "beta")];
  const tracker = routeByProject(
    {
      tasks: recording("tasks", calls, tasksItems),
      github:
        github === "recording" ? recording("github", calls, [item("beta#7", "beta")]) : github,
      linear: recording("linear", calls, []),
    },
    Effect.sync(() => {
      reads += 1;
      return policy;
    }),
  );
  return { tracker, calls, reads: () => reads };
};

const onGithub = setProjectTracker(DEFAULT_POLICY, "beta", "github");

describe("routeByProject", () => {
  it.live("a local tasks id goes to tasks and reads no policy", () =>
    Effect.gen(function* () {
      const { tracker, calls, reads } = world(onGithub);
      yield* tracker.claim("ts-1");
      yield* tracker.label("ts-1", "size:2");
      expect(calls).toEqual(["tasks claim ts-1", "tasks label ts-1 size:2"]);
      expect(reads()).toBe(0);
    }),
  );

  it.live("an issue id goes to its project's tracker", () =>
    Effect.gen(function* () {
      const { tracker, calls } = world(onGithub);
      yield* tracker.complete("beta#7");
      yield* tracker.lookup("alpha#3");
      expect(calls).toEqual(["github complete beta#7", "tasks lookup alpha#3"]);
    }),
  );

  it.live("show, log and url route a tasks, a GitHub and a Linear id to its tracker", () =>
    Effect.gen(function* () {
      const { tracker, calls } = world(setProjectTracker(onGithub, "gamma", "linear"));
      for (const id of ["ts-1", "beta#7", "gamma#ENG-3"]) {
        yield* tracker.lookup(id);
        yield* tracker.logs(id);
        yield* tracker.log(id, "note");
        yield* tracker.url(id);
      }
      expect(calls).toEqual([
        ...["lookup", "logs", "log", "url"].map((call) => `tasks ${call} ts-1`),
        ...["lookup", "logs", "log", "url"].map((call) => `github ${call} beta#7`),
        ...["lookup", "logs", "log", "url"].map((call) => `linear ${call} gamma#ENG-3`),
      ]);
    }),
  );

  it.live("calls that name a project or a parent route by it", () =>
    Effect.gen(function* () {
      const { tracker, calls } = world(onGithub);
      yield* tracker.ready("beta");
      yield* tracker.dependencies("alpha");
      yield* tracker.add({ project: "beta", title: "t", description: "", labels: [] });
      yield* tracker.list({ parent: "beta#1" });
      expect(calls).toEqual([
        "github ready beta",
        "tasks dependencies alpha",
        "github add beta",
        'github list {"parent":"beta#1"}',
      ]);
    }),
  );

  it.live("ready everywhere joins tasks projects with each other tracker's", () =>
    Effect.gen(function* () {
      const { tracker } = world(onGithub);
      const ready = yield* tracker.ready(undefined);
      expect(ready.map((each) => each.id)).toEqual(["ts-1", "beta#7"]);
    }),
  );

  it.live("a tracker that fails is left out of a read everywhere", () =>
    Effect.gen(function* () {
      const { tracker } = world(onGithub, failing);
      const ready = yield* tracker.ready(undefined);
      expect(ready.map((each) => each.id)).toEqual(["ts-1"]);
    }),
  );

  it.live("a read of closed work everywhere joins the trackers and fails with any of them", () =>
    Effect.gen(function* () {
      const since = new Date(0);
      const { tracker } = world(onGithub);
      const items = yield* tracker.openOrClosedSince(undefined, since);
      expect(items.map((each) => each.id)).toEqual(["ts-1", "beta#7"]);
      const broken = world(onGithub, failing).tracker;
      const error = yield* Effect.flip(broken.openOrClosedSince(undefined, since));
      expect(error.detail).toBe("adapter not built");
    }),
  );

  it.live("blocks goes to the tracker both ids share and refuses an edge across trackers", () =>
    Effect.gen(function* () {
      const { tracker, calls } = world(setProjectTracker(DEFAULT_POLICY, "beta", "github"));
      yield* tracker.blocks("beta#7", "beta#8");
      yield* tracker.blocks("ts-1", "ts-2");
      expect(calls).toEqual(["github blocks beta#7 beta#8", "tasks blocks ts-1 ts-2"]);
      const exit = yield* Effect.exit(tracker.blocks("ts-1", "beta#7"));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("one tracker");
      expect(calls).toHaveLength(2);
    }),
  );

  it.live("a call routed to a tracker that fails fails", () =>
    Effect.gen(function* () {
      const { tracker } = world(onGithub, failing);
      const exit = yield* Effect.exit(tracker.claim("beta#7"));
      expect(exit._tag).toBe("Failure");
    }),
  );
});

layer(ScratchStore.with(Tasks.layerAt), { excludeTestServices: true })(
  "TasksTracker.add proposed",
  (it) => {
    it.effect("files a proposed task that ready does not return", () =>
      Effect.gen(function* () {
        const result = yield* Effect.gen(function* () {
          const tracker = yield* TasksTracker;
          const id = yield* tracker.add({
            project: "demo",
            title: "idea",
            description: "body",
            labels: [],
            status: "proposed",
          });
          const ready = yield* tracker.ready("demo");
          const listed = yield* tracker.list({ project: "demo" });
          return {
            id,
            ready: ready.map((item) => item.id),
            status: listed.find((item) => item.id === id)?.status,
          };
        });
        expect(result.status).toBe("proposed");
        expect(result.ready).not.toContain(result.id);
      }),
    );

    it.effect("keeps a caller reference label on the task", () =>
      Effect.gen(function* () {
        const labels = yield* Effect.gen(function* () {
          const tracker = yield* TasksTracker;
          const id = yield* tracker.add({
            project: "demo",
            title: "threaded task",
            description: "body",
            labels: ["ref:tavern-42"],
          });
          return yield* tracker.lookup(id).pipe(Effect.map(Option.map((item) => item.labels)));
        });
        expect(labels).toEqual(Option.some(["ref:tavern-42"]));
      }),
    );
  },
);
