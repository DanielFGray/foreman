import { describe, expect, it, test } from "@effect/vitest";
import { spendsUnder } from "./scratch-store.ts";
import { Effect, Option } from "effect";
import type { Ladder } from "./ladder.ts";
import { TrackerError } from "./errors.ts";
import { coveredByQueue, interleave, queueEntriesOf, queueFrom } from "./queue.ts";
import type { Item } from "./records.ts";
import { charged } from "./task-fixture.ts";
import { RED_TARGET_LABEL } from "tasks";

const now = new Date("2026-08-14T00:00:00Z");

const task = (
  id: string,
  project: string,
  priority: number,
  createdAt = now,
  labels: ReadonlyArray<string> = [],
  parent: string | undefined = undefined,
): Item => ({
  id,
  project,
  priority,
  title: id,
  labels,
  description: "",
  parent: Option.fromNullishOr(parent),
  createdAt: createdAt,
  updatedAt: new Date(0),
  lastActivityAt: new Date(0),
  closedAt: Option.none(),
  definitionOfDone: Option.none(),
  type: "task",
  status: "open",
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
});

const bug = (id: string, project: string, priority: number, createdAt = now): Item =>
  task(id, project, priority, createdAt, ["bug"]);

const ancient = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

describe("interleave", () => {
  test("never rotates lower-priority work ahead", () => {
    const result = interleave(
      [task("a1", "a", 1), task("a2", "a", 1), task("b2", "b", 2)],
      ["a", "b"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["a1", "a2", "b2"]);
  });

  test("rotates projects within a priority", () => {
    const result = interleave(
      [task("a1", "a", 1), task("a2", "a", 1), task("b1", "b", 1), task("b2", "b", 1)],
      ["a", "b"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["a1", "b1", "a2", "b2"]);
  });

  test("keeps only configured projects from the global ready set", () => {
    const result = interleave(
      [task("a1", "a", 1), task("b1", "b", 1), task("c1", "c", 1)],
      ["a", "c"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["a1", "c1"]);
  });

  test("ages waiting tasks within the bounded score", () => {
    const result = interleave(
      [task("new-high", "a", 1), task("old-medium", "b", 2, weekAgo)],
      ["a", "b"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["new-high", "old-medium"]);
  });

  test("a fresh p1 always outranks a week-old p2 bug", () => {
    const result = interleave([bug("old-bug", "a", 2, weekAgo), task("fresh", "a", 1)], ["a"], now);
    expect(result.map(({ id }) => id)).toEqual(["fresh", "old-bug"]);
  });

  test("a fresh p1 outranks a p2 with every credit", () => {
    const result = interleave(
      [bug("crowded-p2", "b", 2, ancient), task("fresh-p1", "a", 1)],
      ["a", "b"],
      now,
      (t) => (t.id === "crowded-p2" ? 1 : 0),
    );
    expect(result.map(({ id }) => id)).toEqual(["fresh-p1", "crowded-p2"]);
  });

  test("rotates projects across nearby continuous scores", () => {
    const result = interleave(
      [task("a1", "a", 1), task("a2", "a", 1.1), task("b1", "b", 1.2), task("b2", "b", 1.3)],
      ["a", "b"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["a1", "b1", "a2", "b2"]);
  });

  // A backlog filed almost entirely at one priority sorts by age alone, so a
  // feature batch entered first drains ahead of every defect.
  test("puts a defect ahead of same-priority work no matter how long that has waited", () => {
    const result = interleave(
      [task("feature", "a", 1, ancient), bug("defect", "a", 1)],
      ["a"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["defect", "feature"]);
  });

  test("still ranks defects among themselves by priority", () => {
    const result = interleave([bug("low", "a", 3), bug("high", "a", 1)], ["a"], now);
    expect(result.map(({ id }) => id)).toEqual(["high", "low"]);
  });

  test("a task closing out its epic outranks unrelated same-priority work", () => {
    const result = interleave([task("feature", "a", 1), task("closer", "a", 1)], ["a"], now, (t) =>
      t.id === "closer" ? 0.99 : 0,
    );

    expect(result.map(({ id }) => id)).toEqual(["closer", "feature"]);
  });

  test("a red-target fix ranks before a fresh priority-1 defect", () => {
    // The fix unblocks the project's whole landing queue, so its credit clears
    // even the lowest score another non-chosen task can reach.
    const result = interleave(
      [bug("defect", "a", 1), task("red-fix", "a", 2, now, [RED_TARGET_LABEL])],
      ["a"],
      now,
    );

    expect(result.map(({ id }) => id)).toEqual(["red-fix", "defect"]);
  });

  test("early epic progress barely moves the score", () => {
    const result = interleave(
      [task("urgent", "a", 1), task("half-done-epic", "a", 2)],
      ["a"],
      now,
      (t) => (t.id === "half-done-epic" ? 0.5 : 0),
    );

    expect(result.map(({ id }) => id)).toEqual(["urgent", "half-done-epic"]);
  });
});

describe("queueFrom", () => {
  const rung = (name: string): Ladder[number] => ({
    name,
    harness: "opencode",
    model: undefined,
    spends: spendsUnder("opencode"),
    level: 0,
    enabled: true,
    author: true,
    unmetered: false,
  });
  const ladder: Ladder = [rung("cheap"), { ...rung("top"), level: 1 }];
  const epic = (id: string, status: Item["status"]): Item => ({
    ...task(id, "a", 1),
    type: "epic",
    status,
  });
  // Tasks here sit under their direct parent only, so each one's chain is that parent.
  const directChains = (items: ReadonlyArray<Item>) =>
    new Map(items.map((item) => [item.id, Option.isSome(item.parent) ? [item.parent.value] : []]));
  const reading = (
    ready: ReadonlyArray<Item>,
    failed: ReadonlyArray<string> = [],
    entries: ReadonlyArray<{ id: string; item: Item | undefined; unreadable?: string }> = [],
  ) => ({
    ready,
    ladder,
    projects: ["a"],
    epics: [],
    failed: new Set(failed),
    chains: directChains(ready),
    entries: entries.map(({ id, item, unreadable }) => ({
      id,
      item: Option.fromNullishOr(item),
      ...(unreadable === undefined ? {} : { unreadable }),
    })),
    now,
  });
  const ids = (tasks: ReadonlyArray<Item>) => tasks.map(({ id }) => id);

  // A red target holds every landing in its project, so its fix must start
  // even when the operator queued nothing for it and fallback is 0.
  test("grants a fix for a red landing target ahead of the queue's entries", () => {
    const red = { ...task("red", "a", 3), labels: ["target:red"] };
    const queued = task("queued", "a", 1);
    const split = queueFrom(reading([queued, red], [], [{ id: "queued", item: queued }]));
    expect(ids(split.queue)).toEqual(["red", "queued"]);
  });

  test("parks a task every rung has failed, and one parked for the operator", () => {
    const split = queueFrom(
      reading([
        { ...task("spent", "a", 1), charges: [charged("cheap"), charged("top")] },
        { ...task("asked", "a", 1), parked: "asked" },
        { ...task("ready", "a", 1), charges: [charged("cheap")] },
      ]),
    );
    expect(ids(split.taskList)).toEqual(["ready"]);
    expect(ids(split.yours)).toEqual(["spent", "asked"]);
    expect(split.queue).toEqual([]);
  });

  test("keeps onboarding and twice-failed dispatches out of the task list", () => {
    const split = queueFrom(
      reading(
        [task("salvage", "a", 1, now, ["onboard"]), task("broken", "a", 1), task("ok", "a", 1)],
        ["broken"],
      ),
    );
    expect(ids(split.taskList)).toEqual(["ok"]);
    expect(split.yours).toEqual([]);
  });

  test("the work queue takes the operator's entries in order, then epics expand in score order", () => {
    const [low, high] = [task("low", "a", 3, now, [], "ep"), task("high", "a", 1, now, [], "ep")];
    const split = queueFrom(
      reading(
        [low, high, task("other", "a", 1)],
        [],
        [
          { id: "high", item: high },
          { id: "ep", item: epic("ep", "in_progress") },
          { id: "other", item: task("other", "a", 1) },
        ],
      ),
    );
    expect(ids(split.queue)).toEqual(["high", "low", "other"]);
  });

  test("an epic entry expands to its ready tasks in score order", () => {
    const low = task("low", "a", 3, now, [], "ep");
    const high = task("high", "a", 1, now, [], "ep");
    const split = queueFrom(
      reading([low, high], [], [{ id: "ep", item: epic("ep", "in_progress") }]),
    );
    expect(ids(split.queue)).toEqual(["high", "low"]);
    expect(ids(split.taskList)).toEqual(["high", "low"]);
  });

  test("a closed entry contributes nothing, and an id that is not ready is passed over", () => {
    const split = queueFrom(
      reading(
        [task("ok", "a", 1)],
        [],
        [
          { id: "gone", item: undefined },
          { id: "done", item: { ...task("done", "a", 1), status: "done" } },
          { id: "ok", item: task("ok", "a", 1) },
        ],
      ),
    );
    expect(ids(split.queue)).toEqual(["ok"]);
  });

  test("leaves out projects that take no new work", () => {
    const split = queueFrom(
      reading([task("elsewhere", "b", 1), { ...task("asked", "b", 1), parked: "asked" }]),
    );
    expect(split.taskList).toEqual([]);
    expect(split.yours).toEqual([]);
  });

  test("ranks a task under a nearly done epic ahead of its band", () => {
    const child = (id: string, status: Item["status"]): Item => ({
      ...task(id, "a", 2, now, [], "ep"),
      status,
    });
    const epicItem = { ...epic("ep", "in_progress") };
    const split = queueFrom({
      ...reading([task("plain", "a", 2), task("last", "a", 2, now, [], "ep")]),
      epics: [{ epic: epicItem, children: [child("done", "done"), child("last", "open")] }],
      chains: new Map(),
    });
    expect(ids(split.taskList)).toEqual(["last", "plain"]);
  });

  test("an unreadable entry keeps the grant and the readable entries around it", () => {
    const ok = task("ok", "a", 1);
    const split = queueFrom(
      reading(
        [ok],
        [],
        [
          { id: "ep", item: undefined, unreadable: "tracker unreachable" },
          { id: "ok", item: ok },
        ],
      ),
    );
    expect(ids(split.queue)).toEqual(["ok"]);
  });

  test("coveredByQueue includes task entries and tasks under an epic entry", () => {
    const taskEntry = task("t1", "a", 1);
    const child = task("t2", "a", 1, now, [], "ep");
    const covered = coveredByQueue(
      [
        { id: "t1", item: Option.some(taskEntry) },
        { id: "ep", item: Option.some(epic("ep", "in_progress")) },
      ],
      [taskEntry, child, task("t3", "a", 1)],
      new Map([["t2", ["ep"]]]),
    );
    expect([...covered].sort()).toEqual(["t1", "t2"]);
  });

  test("coveredByQueue honours an unreadable entry by its own id", () => {
    const covered = coveredByQueue(
      [{ id: "t1", item: Option.none(), unreadable: "tracker unreachable" }],
      [task("t1", "a", 1), task("t0", "a", 1)],
      new Map(),
    );
    expect([...covered]).toEqual(["t1"]);
  });
});

describe("queueEntriesOf", () => {
  it.live("keeps a failed lookup as unreadable and the other entries readable", () =>
    Effect.gen(function* () {
      const entries = yield* queueEntriesOf(["a", "b", "c"], (id) =>
        id === "b"
          ? Effect.fail(new TrackerError({ command: "show b", detail: "tracker unreachable" }))
          : Effect.succeed(id === "a" ? Option.some(task("a", "x", 1)) : Option.none<Item>()),
      );
      expect(
        entries.map((entry) => [entry.id, Option.isSome(entry.item), entry.unreadable]),
      ).toEqual([
        ["a", true, undefined],
        ["b", false, "TrackerError: show b: tracker unreachable"],
        ["c", false, undefined],
      ]);
    }),
  );
});
