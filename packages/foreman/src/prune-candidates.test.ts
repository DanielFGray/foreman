import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import { Item } from "tasks";
import { pruneCandidates } from "./prune-candidates.ts";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-21T00:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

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
      now,
    );
    expect(picked.map((task) => task.id)).toEqual(["ts-old", "ts-mid", "ts-month"]);
  });

  test("idleness is the later of the last update and the last log, so a fresh log keeps a task out", () => {
    const picked = pruneCandidates(
      [item("ts-logged", { updatedAt: daysAgo(90), lastActivityAt: daysAgo(3) })],
      now,
    );
    expect(picked).toEqual([]);
  });

  test("drops tasks that are not open, and epics", () => {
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
      now,
    );
    expect(picked.map((task) => task.id)).toEqual(["ts-open"]);
  });

  test("bounds the batch to 20, taking the oldest", () => {
    const tasks = Array.from({ length: 25 }, (_, index) =>
      item(`ts-${String(index).padStart(6, "0")}`, { lastActivityAt: daysAgo(40 + index) }),
    );
    const picked = pruneCandidates(tasks, now);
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
    pruneCandidates(tasks, now);
    expect(tasks.map((task) => task.id)).toEqual(before);
  });
});
