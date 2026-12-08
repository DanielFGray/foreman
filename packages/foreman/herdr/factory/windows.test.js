import { describe, expect, test } from "bun:test";
import { placementOf, terminalWindowSpec, windowMoves, windowSpec } from "./windows.js";

const token = (key, terminal, lane = "authoring") => ({
  key,
  label: `task ${key}`,
  terminal,
  lane,
});
const keys = (tokens) => tokens.map((t) => t.key);

describe("windowMoves", () => {
  test("opens a wanted task that this floor has not shown, as after a restart", () => {
    const moves = windowMoves(["a"], new Map(), [token("a", "t7")]);
    expect(keys(moves.open)).toEqual(["a"]);
    expect(moves.close).toEqual([]);
  });

  test("leaves a window alone while its task's terminal stays the same", () => {
    const moves = windowMoves(["a"], new Map([["a", "t7"]]), [token("a", "t7")]);
    expect(moves).toEqual({ open: [], close: [] });
  });

  test("opens again on the new terminal when the task's agent changes", () => {
    const moves = windowMoves(["a"], new Map([["a", "t7"]]), [token("a", "t9", "review")]);
    expect(keys(moves.open)).toEqual(["a"]);
    expect(moves.open[0].terminal).toBe("t9");
  });

  test("closes the window of a task that left the floor, landed, or has no agent", () => {
    const shown = new Map([
      ["gone", "t1"],
      ["landed", "t2"],
      ["idle", "t3"],
    ]);
    const moves = windowMoves(["gone", "landed", "idle"], shown, [
      token("landed", "t2", "landed"),
      token("idle", null),
    ]);
    expect(moves.open).toEqual([]);
    expect(moves.close).toEqual(["gone", "landed", "idle"]);
  });

  test("forgets a shown window that is no longer wanted", () => {
    const moves = windowMoves([], new Map([["a", "t7"]]), [token("a", "t7")]);
    expect(moves).toEqual({ open: [], close: ["a"] });
  });
});

describe("windowSpec", () => {
  test("is a window keyed by task, a title bar of this mod over the task's terminal", () => {
    const spec = windowSpec(token("a", "t7"));
    expect(spec.kind).toBe("window");
    expect(spec.key).toBe("factory/a");
    const [bar, term] = spec.layout.children;
    expect(bar.content).toEqual({
      mod: "factory",
      props: { part: "window", task: "a", label: "task a", terminal: "t7" },
    });
    expect(term.content).toEqual({ terminal: "t7" });
  });
});

describe("placementOf", () => {
  test("reads the layout's factory_terminals choice, a window when unset or unknown", () => {
    expect(placementOf({ factory_terminals: "split" })).toBe("split");
    expect(placementOf({ factory_terminals: "tab" })).toBe("tab");
    expect(placementOf({})).toBe("window");
    expect(placementOf({ factory_terminals: "sideways" })).toBe("window");
  });
});

describe("terminalWindowSpec", () => {
  const spec = terminalWindowSpec({ terminal: "t5", title: "vim notes", folder: "/work/app" });

  test("is keyed by terminal and kept across a restart", () => {
    expect(spec.kind).toBe("window");
    expect(spec.key).toBe("factory/terminal/t5");
    expect(spec.keep).toBe(true);
  });

  test("has a title bar with no task over the terminal", () => {
    const [bar, term] = spec.layout.children;
    expect(bar.content).toEqual({
      mod: "factory",
      props: { part: "window", task: null, label: "vim notes", terminal: "t5" },
    });
    expect(term.content).toEqual({ terminal: "t5" });
  });

  test("shares its size and layout shape with a task's window", () => {
    const task = windowSpec(token("a", "t7"));
    expect([spec.width, spec.height, spec.layout.type]).toEqual([
      task.width,
      task.height,
      task.layout.type,
    ]);
    expect(task.keep).toBeUndefined();
  });
});
