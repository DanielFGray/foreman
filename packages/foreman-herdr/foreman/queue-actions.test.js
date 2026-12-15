import { expect, test } from "bun:test";
import { queueChoicesOf } from "./queue-actions.js";

const row = (overrides) => ({ key: "ts-a", epic: false, queued: null, ...overrides });

test("a ready task the queue does not hold is offered to queue", () => {
  expect(queueChoicesOf(row({}), [1])).toEqual([{ label: "queue it", argv: ["queue", "add", "ts-a"] }]);
});

test("an epic is never queued from the pane", () => {
  expect(queueChoicesOf(row({ epic: true }), [])).toEqual([]);
});

test("up and down move to the nearest visible neighbour, passing a hidden entry", () => {
  // Policy queue [ts-a, ts-b (another project), ts-c]: the pane shows places 1 and 3.
  expect(queueChoicesOf(row({ key: "ts-c", queued: 3 }), [1, 3])[1].argv).toEqual(["queue", "move", "ts-c", "1"]);
  expect(queueChoicesOf(row({ queued: 1 }), [1, 3])).toEqual([
    { label: "unqueue", argv: ["queue", "rm", "ts-a"] },
    { label: "down", argv: ["queue", "move", "ts-a", "3"] },
  ]);
});

test("the first and last visible entries have no up and no down", () => {
  expect(queueChoicesOf(row({ queued: 1 }), [1]).map((choice) => choice.label)).toEqual(["unqueue"]);
});

test("a missing row offers nothing", () => {
  expect(queueChoicesOf(undefined, [])).toEqual([]);
});
