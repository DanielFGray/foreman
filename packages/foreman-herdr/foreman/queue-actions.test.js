import { expect, test } from "bun:test";
import { queueChoicesOf } from "./queue-actions.js";

const row = (overrides) => ({ key: "ts-a", epic: false, queued: null, ...overrides });

test("a ready task the queue does not hold is offered to queue", () => {
  expect(queueChoicesOf(row({}), 2)).toEqual([{ label: "queue it", argv: ["queue", "add", "ts-a"] }]);
});

test("an epic is never queued from the pane", () => {
  expect(queueChoicesOf(row({ epic: true }), 2)).toEqual([]);
});

test("a queued entry in the middle can move either way and be removed", () => {
  expect(queueChoicesOf(row({ queued: 2 }), 3).map((choice) => choice.label)).toEqual([
    "unqueue",
    "up",
    "down",
  ]);
  expect(queueChoicesOf(row({ queued: 2 }), 3)[1].argv).toEqual(["queue", "move", "ts-a", "1"]);
});

test("the first entry has no up and the last has no down", () => {
  expect(queueChoicesOf(row({ queued: 1 }), 2).map((choice) => choice.label)).toEqual(["unqueue", "down"]);
  expect(queueChoicesOf(row({ queued: 2 }), 2).map((choice) => choice.label)).toEqual(["unqueue", "up"]);
});

test("a missing row offers nothing", () => {
  expect(queueChoicesOf(undefined, 0)).toEqual([]);
});
