import { describe, expect, test } from "bun:test";
import { clearingOf } from "./scopes.js";

const item = (modes = []) => ({ id: "ts-1", modes });

describe("clearingOf", () => {
  test("no scoped entry offers nothing", () => {
    expect(clearingOf(item())).toBeNull();
    expect(clearingOf(item([{ step: "author", mode: "on", scope: null }]))).toBeNull();
  });

  test("the task's own entry reads as clear, of its own scope", () => {
    expect(clearingOf(item([{ step: "land", mode: "on", scope: "ts-1" }]))).toEqual({
      scopes: ["ts-1"],
      label: "clear",
    });
  });

  test("an epic's entry names the epic, which clearing takes back from every task under it", () => {
    expect(clearingOf(item([{ step: "author", mode: "on", scope: "ep-2" }]))).toEqual({
      scopes: ["ep-2"],
      label: "clear ep-2",
    });
  });

  test("a scope named twice is listed once, and several read as a count", () => {
    const modes = [
      { step: "author", mode: "on", scope: "ep-2" },
      { step: "review", mode: "off", scope: "ep-2" },
      { step: "land", mode: "off", scope: "ts-1" },
    ];
    expect(clearingOf(item(modes))).toEqual({ scopes: ["ep-2", "ts-1"], label: "clear 2 scopes" });
  });
});
