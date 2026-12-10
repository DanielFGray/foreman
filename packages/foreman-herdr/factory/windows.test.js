import { describe, expect, test } from "bun:test";
import {
  pipelineSpec,
  tasksSpec,
  placementOf,
  routeOf,
  terminalWindowSpec,
  tidyPlaces,
  windowMoves,
  windowSpec,
  DEFAULT_SIZES,
  MIN_SIZE,
  rememberedSize,
  sizeAfter,
} from "./windows.js";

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

describe("pipelineSpec", () => {
  test("is a keyed window for the project's editor part", () => {
    expect(pipelineSpec("api")).toMatchObject({
      mod: "factory",
      kind: "window",
      key: "pipeline-api",
      props: { part: "pipeline", project: "api" },
    });
  });

  test("keys each project apart, so two editors can stand side by side", () => {
    expect(pipelineSpec("api").key).not.toBe(pipelineSpec("web").key);
  });

  test("carries a custom server url only when there is one", () => {
    expect("url" in pipelineSpec("api").props).toBe(false);
    expect(pipelineSpec("api", "ws://example.test/rpc").props.url).toBe("ws://example.test/rpc");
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

describe("tidyPlaces", () => {
  const size = { width: 100, height: 60 };

  test("lays windows left to right, then on the next row", () => {
    const places = tidyPlaces(3, { width: 250, height: 400 }, size, 10);
    expect(places).toEqual([
      { x: 10, y: 10 },
      { x: 120, y: 10 },
      { x: 10, y: 80 },
    ]);
  });

  test("makes one column when a window is wider than the area", () => {
    const places = tidyPlaces(2, { width: 50, height: 400 }, size, 10);
    expect(places.map((p) => p.x)).toEqual([10, 10]);
  });

  test("overlaps rows upward, keeping a title bar's height, when they do not fit", () => {
    const places = tidyPlaces(4, { width: 130, height: 200 }, size, 10);
    expect(places.map((p) => p.y)).toEqual([10, 50, 90, 130]);
    const tight = tidyPlaces(3, { width: 130, height: 50 }, size, 10);
    expect(tight[1].y - tight[0].y).toBe(28);
  });

  test("places nothing for no windows", () => {
    expect(tidyPlaces(0, { width: 500, height: 500 }, size)).toEqual([]);
  });
});

describe("placementOf", () => {
  test("knows the main placement", () => {
    expect(placementOf({ factory_terminals: "main" })).toBe("main");
    expect(placementOf({ factory_terminals: "nope" })).toBe("window");
  });
});

describe("routeOf", () => {
  const task = { task: true, agent: true };
  const shell = { task: false, agent: false };
  const hand = { task: false, agent: true };

  test("window always opens a window", () => {
    for (const one of [task, shell, hand]) expect(routeOf("window", one)).toBe("window");
  });

  test("split shows an agent in the agent block and anything else in a window", () => {
    expect(routeOf("split", task)).toBe("agent");
    expect(routeOf("split", hand)).toBe("agent");
    expect(routeOf("split", shell)).toBe("window");
  });

  test("tab keeps a task on agent.focus and shows a hand terminal in main", () => {
    expect(routeOf("tab", task)).toBe("agent");
    expect(routeOf("tab", hand)).toBe("main");
    expect(routeOf("tab", shell)).toBe("main");
  });

  test("main shows everything in main", () => {
    for (const one of [task, shell, hand]) expect(routeOf("main", one)).toBe("main");
  });
});


describe("pipelineSpec task", () => {
  test("carries the task to select only when there is one", () => {
    expect("task" in pipelineSpec("api").props).toBe(false);
    expect(pipelineSpec("api", undefined, "ts-1").props.task).toBe("ts-1");
  });
});

describe("tasksSpec", () => {
  test("is a keyed window for the project's tasks part", () => {
    expect(tasksSpec("api")).toMatchObject({ key: "tasks-api", props: { part: "tasks", project: "api" } });
    expect(tasksSpec("api").key).not.toBe(tasksSpec("web").key);
  });
});

describe("sizeAfter", () => {
  test("grows and shrinks with the pointer", () => {
    const start = { width: 900, height: 560 };
    expect(sizeAfter(start, { x: 100, y: 100 }, { x: 250, y: 40 })).toEqual({ width: 1050, height: 500 });
  });

  test("never below the minimum", () => {
    expect(sizeAfter({ width: 500, height: 300 }, { x: 0, y: 0 }, { x: -900, y: -900 })).toEqual(MIN_SIZE);
  });
});

describe("rememberedSize", () => {
  test("the remembered size of the part", () => {
    expect(rememberedSize({ tasks: { width: 700, height: 400 } }, "tasks")).toEqual({ width: 700, height: 400 });
  });

  test("the default when nothing usable is remembered", () => {
    for (const sizes of [null, undefined, "x", {}, { tasks: null }, { tasks: { width: "a", height: 3 } }])
      expect(rememberedSize(sizes, "tasks")).toEqual(DEFAULT_SIZES.tasks);
    expect(rememberedSize({ tasks: { width: 700, height: 400 } }, "pipeline")).toEqual(DEFAULT_SIZES.pipeline);
  });

  test("a remembered size below the minimum opens at the minimum", () => {
    expect(rememberedSize({ tasks: { width: 10, height: 10 } }, "tasks")).toEqual(MIN_SIZE);
  });
});
