import { describe, expect, it, layer, test } from "@effect/vitest";
import { Effect, Option } from "effect";
import { Item, Tasks } from "tasks";
import { DEFAULT_POLICY, setProjectTracker } from "./policy.ts";
import { TrackerError } from "./errors.ts";
import { ScratchStore } from "./scratch-store.ts";
import { type Adapter, routeByProject, TasksTracker } from "./tracker.ts";
import { cancelPruneCandidate, pruneCandidates, readPruneBatch } from "./prune-candidates.ts";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-21T00:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

const REGISTERED = ["p"];

const item = (id: string, over: Partial<Item> = {}): Item =>
  Item.make({
    id,
    title: `Task ${id}`,
    project: "p",
    type: "task",
    status: "open",
    priority: 2,
    parent: Option.none(),
    labels: [],
    description: "",
    definitionOfDone: Option.none(),
    createdAt: daysAgo(100),
    updatedAt: daysAgo(100),
    closedAt: Option.none(),
    lastActivityAt: daysAgo(100),
    ...over,
  });

describe("pruneCandidates", () => {
  test("keeps open tasks idle for 30 days or more, oldest activity first", () => {
    const picked = pruneCandidates(
      [
        item("ts-new", { lastActivityAt: daysAgo(2) }),
        item("ts-month", { lastActivityAt: daysAgo(30) }),
        item("ts-old", { lastActivityAt: daysAgo(90) }),
        item("ts-mid", { lastActivityAt: daysAgo(45) }),
      ],
      REGISTERED,
      now,
    );
    expect(picked.map((task) => task.id)).toEqual(["ts-old", "ts-mid", "ts-month"]);
  });

  test("idleness is the later of the last update and the last log, so a fresh log keeps a task out", () => {
    const picked = pruneCandidates(
      [item("ts-logged", { updatedAt: daysAgo(90), lastActivityAt: daysAgo(3) })],
      REGISTERED,
      now,
    );
    expect(picked).toEqual([]);
  });

  test("keeps a blocked task, the adapters' name for an open task with an outstanding blocker", () => {
    const picked = pruneCandidates([item("ts-blocked", { status: "blocked" })], REGISTERED, now);
    expect(picked.map((task) => task.id)).toEqual(["ts-blocked"]);
  });

  test("drops tasks that are claimed or not open, and epics", () => {
    const picked = pruneCandidates(
      [
        item("ts-draft", { status: "draft" }),
        item("ts-proposed", { status: "proposed" }),
        item("ts-done", { status: "done" }),
        item("ts-canceled", { status: "canceled" }),
        item("ts-in-progress", { status: "in_progress" }),
        item("ep-epic", { type: "epic" }),
        item("ts-open"),
      ],
      REGISTERED,
      now,
    );
    expect(picked.map((task) => task.id)).toEqual(["ts-open"]);
  });

  test("bounds the batch to 20, taking the oldest", () => {
    const tasks = Array.from({ length: 25 }, (_, index) =>
      item(`ts-${String(index).padStart(6, "0")}`, { lastActivityAt: daysAgo(40 + index) }),
    );
    const picked = pruneCandidates(tasks, REGISTERED, now);
    expect(picked).toHaveLength(20);
    expect(picked[0]?.id).toBe("ts-000024");
    expect(picked[19]?.id).toBe("ts-000005");
  });

  test("does not reorder or mutate the input", () => {
    const tasks = [
      item("ts-a", { lastActivityAt: daysAgo(31) }),
      item("ts-b", { lastActivityAt: daysAgo(60) }),
    ];
    const before = tasks.map((task) => task.id);
    pruneCandidates(tasks, REGISTERED, now);
    expect(tasks.map((task) => task.id)).toEqual(before);
  });
});

describe("readPruneBatch", () => {
  // Only `list` is exercised by the routed read; the other adapter methods are never called.
  const adapter = (list: Adapter["list"]): Adapter =>
    ({ list, lookup: () => Effect.die("unused") }) as unknown as Adapter;

  it.effect(
    "one failing tracker, one registered and one unregistered project: the failing tracker is left out, the unregistered project never appears",
    () =>
      Effect.gen(function* () {
        const policy = setProjectTracker(
          setProjectTracker(DEFAULT_POLICY, "beta", "github"),
          "delta",
          "github",
        );
        const local = [
          item("ts-alpha", { project: "alpha", lastActivityAt: daysAgo(40) }),
          item("ts-gamma", { project: "gamma", lastActivityAt: daysAgo(90) }),
        ];
        const github = adapter((filter) =>
          filter.project === "beta"
            ? Effect.fail(new TrackerError({ command: "list", detail: "read beta" }))
            : Effect.succeed([
                item("delta#1", {
                  project: "delta",
                  status: "blocked",
                  lastActivityAt: daysAgo(60),
                }),
              ]),
        );
        const router = routeByProject(
          { tasks: adapter(() => Effect.succeed(local)), github, linear: github },
          Effect.succeed(policy),
        );
        const batch = yield* readPruneBatch(
          (filter) => router.list(filter),
          ["alpha", "beta", "delta"],
          now,
        );
        expect(batch.map((task) => task.id)).toEqual(["delta#1", "ts-alpha"]);
      }),
  );
});

// The writes run on a real tasks store. A task added now is 40 days idle at `later`.
layer(ScratchStore.with(Tasks.layerAt), { excludeTestServices: true })(
  "cancelPruneCandidate on the tasks store",
  (it) => {
    const later = new Date(Date.now() + 40 * DAY);
    const registered = ["demo"];

    const add = (project: string, title: string) =>
      Effect.gen(function* () {
        const tracker = yield* TasksTracker;
        const id = yield* tracker.add({
          project,
          title,
          description: "",
          labels: [],
        });
        return { tracker, id };
      });

    const stateOf = (tracker: Adapter, id: string) =>
      Effect.gen(function* () {
        const found = yield* tracker.lookup(id);
        const logs = yield* tracker.logs(id);
        return {
          status: Option.getOrThrow(found).status,
          logs: logs.map((entry) => entry.message),
        };
      });

    const down = () => Effect.fail(new TrackerError({ command: "write", detail: "no answer" }));

    it.effect("cancels an unclaimed backlog task and logs the reason", () =>
      Effect.gen(function* () {
        const { tracker, id } = yield* add("demo", "old idea");
        yield* cancelPruneCandidate(tracker, registered, id, " duplicate of ts-other\n", later);
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "canceled",
          logs: ["Canceled: duplicate of ts-other"],
        });
      }),
    );

    it.effect("after a failed cancel writes nothing, and a retry cancels", () =>
      Effect.gen(function* () {
        const { tracker, id } = yield* add("demo", "cancel fails");
        const broken = { ...tracker, cancel: down };
        const failed = yield* Effect.flip(
          cancelPruneCandidate(broken, registered, id, "moot", later),
        );
        expect(failed._tag).toBe("TrackerError");
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "open",
          logs: [],
        });
        yield* cancelPruneCandidate(tracker, registered, id, "moot", later);
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "canceled",
          logs: ["Canceled: moot"],
        });
      }),
    );

    it.effect("after a failed log, a retry adds the reason to the canceled task once", () =>
      Effect.gen(function* () {
        const { tracker, id } = yield* add("demo", "log fails");
        const broken = { ...tracker, log: down };
        yield* Effect.flip(cancelPruneCandidate(broken, registered, id, "moot", later));
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "canceled",
          logs: [],
        });
        yield* cancelPruneCandidate(tracker, registered, id, "moot", later);
        const again = yield* Effect.flip(
          cancelPruneCandidate(tracker, registered, id, "moot", later),
        );
        expect(again.message).toContain("already canceled");
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "canceled",
          logs: ["Canceled: moot"],
        });
      }),
    );

    it.effect("refuses a task claimed since the read, and writes nothing", () =>
      Effect.gen(function* () {
        const { tracker, id } = yield* add("demo", "claimed meanwhile");
        yield* tracker.claim(id);
        const refused = yield* Effect.flip(
          cancelPruneCandidate(tracker, registered, id, "moot", later),
        );
        expect(refused._tag).toBe("Refused");
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "in_progress",
          logs: [],
        });
      }),
    );

    it.effect("refuses a task of an unregistered project, which the batch never holds", () =>
      Effect.gen(function* () {
        const { tracker, id } = yield* add("elsewhere", "not ours to prune");
        const refused = yield* Effect.flip(
          cancelPruneCandidate(tracker, registered, id, "moot", later),
        );
        expect(refused.message).toContain("not a task in a registered project");
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "open",
          logs: [],
        });
      }),
    );

    it.effect("refuses an unknown id and an empty reason", () =>
      Effect.gen(function* () {
        const { tracker, id } = yield* add("demo", "no reason");
        const unknown = yield* Effect.flip(
          cancelPruneCandidate(tracker, registered, "ts-nope00", "moot", later),
        );
        expect(unknown.message).toContain("no task ts-nope00");
        const empty = yield* Effect.flip(
          cancelPruneCandidate(tracker, registered, id, "  ", later),
        );
        expect(empty.message).toContain("the reason is empty");
        expect(yield* stateOf(tracker, id)).toEqual({
          status: "open",
          logs: [],
        });
      }),
    );
  },
);
