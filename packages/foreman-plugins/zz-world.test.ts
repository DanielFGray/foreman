import { test, expect } from "bun:test";
import { world } from "foreman/scratch-demo-world";
import { existsSync } from "node:fs";

test("logs the demo world path", () => {
  console.log("scratch:", world.tasksDb);
  expect(existsSync(world.tasksDb)).toBe(true);
});
