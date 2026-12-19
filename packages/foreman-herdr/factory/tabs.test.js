import { describe, expect, test } from "bun:test";
import {
  activeKey,
  hiddenTabs,
  moveIndex,
  overflowMenu,
  tabLabel,
  tabLead,
  tabMenu,
  newSwipe,
  tabShape,
  wheelAction,
  wheelStep,
} from "./tabs.js";

const claudePane = (over = {}) => ({
  id: "p1",
  tab: "t1",
  terminal: "term-1",
  title: "Fixing bug",
  program: { key: "claude", name: "Claude", agent: true, icon: "claude.svg", tint: true },
  ...over,
});

const shellPane = (over = {}) => ({
  id: "p2",
  tab: "t1",
  terminal: "term-2",
  title: "zsh",
  program: { key: "zsh", name: "Zsh", agent: false, icon: null, tint: false },
  ...over,
});

describe("tabLead", () => {
  test("prefers an agent pane over a shell pane in the same tab", () => {
    const tab = { id: "t1" };
    const shell = shellPane();
    const agent = claudePane();
    expect(tabLead(tab, [shell, agent])).toBe(agent);
  });

  test("falls back to the first pane in the tab, or null", () => {
    const shell = shellPane();
    expect(tabLead({ id: "t1" }, [shell])).toBe(shell);
    expect(tabLead({ id: "t2" }, [shell])).toBeNull();
  });
});

describe("tabLabel", () => {
  test("uses an explicit operator name even when the agent has a live title", () => {
    const tab = { id: "t1", name: "Review", named: true };
    expect(tabLabel(tab, claudePane({ title: "Running tests" }))).toBe("Review");
  });

  test("follows the agent live title when unnamed or named after the program", () => {
    const lead = claudePane({ title: "✦ [ ! ] Fixing layout" });
    expect(tabLabel({ id: "t1", name: "1", named: false }, lead)).toBe("Fixing layout");
    expect(tabLabel({ id: "t1", name: "Claude", named: true }, lead)).toBe("Fixing layout");
  });

  test("ignores path, user@host, terminal id and program name as live titles", () => {
    const tab = { id: "t1", name: "1", named: false };
    expect(tabLabel(tab, claudePane({ title: "~/build/foreman" }))).toBe("Claude");
    expect(tabLabel(tab, claudePane({ title: "dan@host" }))).toBe("Claude");
    expect(tabLabel(tab, claudePane({ title: "term-1" }))).toBe("Claude");
    expect(tabLabel(tab, claudePane({ title: "claude" }))).toBe("Claude");
  });

  test("falls back to Terminal when unnamed and without a pane program", () => {
    expect(tabLabel({ id: "t1", name: "1", named: false }, null)).toBe("Terminal");
    expect(tabLabel({ id: "t1", name: "2", named: false }, shellPane())).toBe("Zsh");
  });
});

describe("tabMenu", () => {
  test("offers rename, new tab and confirmed close", () => {
    const items = tabMenu({ id: "t1", name: "Work" }, "sp1", "Work");
    expect(items.map((item) => item.id)).toEqual(["rename", "new", "close"]);
    expect(items[0].act).toEqual({
      do: "rename",
      command: "tab.rename",
      args: { id: "t1" },
      current: "Work",
    });
    expect(items[1].act).toEqual({
      do: "run",
      command: "tab.new",
      args: { space: "sp1" },
    });
    expect(items[2]).toMatchObject({
      confirm: "close Work?",
      act: { do: "run", command: "tab.close", args: { id: "t1" } },
    });
  });
});

describe("hiddenTabs", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const widths = new Map([
    ["a", 100],
    ["b", 100],
    ["c", 100],
    ["d", 100],
  ]);

  test("lists tabs partly out of view on each side, nearest first", () => {
    expect(hiddenTabs(tabs, widths, 120, 150)).toEqual({
      left: ["b", "a"],
      right: ["c", "d"],
    });
  });

  test("counts the gap between tabs", () => {
    const two = [{ id: "a" }, { id: "b" }];
    const w = new Map([["a", 100], ["b", 100]]);
    expect(hiddenTabs(two, w, 0, 200)).toEqual({ left: [], right: [] });
    expect(hiddenTabs(two, w, 0, 200, 3)).toEqual({ left: [], right: ["b"] });
  });

  test("returns empty lists when the viewport is not laid out yet", () => {
    expect(hiddenTabs(tabs, widths, 0, 0)).toEqual({ left: [], right: [] });
  });

  test("returns null when a tab has not been measured yet", () => {
    const partial = new Map([["a", 100]]);
    expect(hiddenTabs(tabs, partial, 0, 200)).toBeNull();
  });
});

describe("overflowMenu", () => {
  test("builds tab.select items with zoomed suffix", () => {
    const tabs = [
      { id: "t1", name: "One", named: true, zoomed: false },
      { id: "t2", name: "Two", named: true, zoomed: true },
    ];
    expect(overflowMenu(["t1", "missing", "t2"], tabs, [])).toEqual([
      { id: "select-t1", label: "One", act: { do: "run", command: "tab.select", args: { id: "t1" } } },
      { id: "select-t2", label: "Two Z", act: { do: "run", command: "tab.select", args: { id: "t2" } } },
    ]);
  });
});

describe("moveIndex", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  test("returns 1-based destination index for valid drag moves", () => {
    expect(moveIndex(tabs, "a", "c")).toBe(3);
    expect(moveIndex(tabs, "c", "a")).toBe(1);
  });

  test("returns null for same tab or missing ids", () => {
    expect(moveIndex(tabs, "a", "a")).toBeNull();
    expect(moveIndex(tabs, "a", "z")).toBeNull();
    expect(moveIndex(tabs, null, "b")).toBeNull();
  });
});

describe("wheelAction", () => {
  test("maps wheel delta to prev/next tab at threshold 1", () => {
    expect(wheelAction(1)).toBe("tab.prev");
    expect(wheelAction(-1)).toBe("tab.next");
    expect(wheelAction(0.5)).toBeNull();
    expect(wheelAction(-0.5)).toBeNull();
  });
});

describe("wheelStep", () => {
  const px = (y, extra = {}) => ({ delta: { y }, ...extra });

  test("a notch switches one tab", () => {
    expect(wheelStep(newSwipe(), { delta_lines: { y: 1 }, delta: { y: 0 } }, 0)).toBe("tab.prev");
    expect(wheelStep(newSwipe(), { delta_lines: { y: -1 }, delta: { y: 0 } }, 0)).toBe("tab.next");
  });

  test("a short swipe switches one tab, not one per event", () => {
    const swipe = newSwipe();
    const out = [8, 8, 8, 8, 8].map((y, i) => wheelStep(swipe, px(y), 1000 + i * 16));
    expect(out.filter(Boolean)).toEqual(["tab.prev"]);
  });

  test("a long swipe keeps going a tab per 60 px, at most one per 100 ms", () => {
    const swipe = newSwipe();
    const out = [];
    for (let i = 0; i < 30; i++) out.push(wheelStep(swipe, px(-10), 1000 + i * 16));
    // 480 ms and 300 px: 20 + 60 * 4 reached, but 100 ms apart limits it.
    const steps = out.filter(Boolean);
    expect(steps.length).toBeGreaterThan(1);
    expect(steps.length).toBeLessThanOrEqual(5);
    expect(new Set(steps)).toEqual(new Set(["tab.next"]));
  });

  test("after the first tab, the next takes 60 px", () => {
    const swipe = newSwipe();
    expect(wheelStep(swipe, px(-20), 1000)).toBe("tab.next");
    expect(wheelStep(swipe, px(-20), 1200)).toBeNull();
    expect(wheelStep(swipe, px(-20), 1400)).toBeNull();
    expect(wheelStep(swipe, px(-20), 1600)).toBe("tab.next");
  });

  test("a second switch waits 100 ms after the first", () => {
    const swipe = newSwipe();
    expect(wheelStep(swipe, px(-20), 1000)).toBe("tab.next");
    expect(wheelStep(swipe, px(-60), 1050)).toBeNull();
    expect(wheelStep(swipe, px(-1), 1110)).toBe("tab.next");
  });

  test("a change of direction starts a new gesture", () => {
    const swipe = newSwipe();
    expect(wheelStep(swipe, px(12), 1000)).toBeNull();
    expect(wheelStep(swipe, px(-25), 1016)).toBe("tab.next");
  });

  test("a pause starts a new gesture", () => {
    const swipe = newSwipe();
    wheelStep(swipe, px(15), 1000);
    expect(wheelStep(swipe, px(15), 1400)).toBeNull();
  });
});

describe("tabShape", () => {
  const row = (ids, active) => ids.map((id) => ({ id, active: id === active }));

  test("changes with the tab set, the order and the selection", () => {
    const base = tabShape(row(["a", "b", "c"], "a"));
    expect(tabShape(row(["a", "b", "c"], "a"))).toBe(base);
    expect(tabShape(row(["a", "b"], "a"))).not.toBe(base);
    expect(tabShape(row(["b", "a", "c"], "a"))).not.toBe(base);
    expect(tabShape(row(["a", "b", "c"], "b"))).not.toBe(base);
  });
});

describe("activeKey", () => {
  const row = (ids, active) => ids.map((id) => ({ id, active: id === active }));

  test("changes when the active tab moves, though its id stays", () => {
    expect(activeKey(row(["a", "b", "c"], "a"))).not.toBe(activeKey(row(["b", "c", "a"], "a")));
  });

  test("is stable for the same row, and null with no active tab", () => {
    expect(activeKey(row(["a", "b"], "b"))).toBe(activeKey(row(["a", "b"], "b")));
    expect(activeKey(row(["a", "b"], null))).toBeNull();
  });
});
