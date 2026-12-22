import { describe, expect, test } from "bun:test";
import { ageText, chipMenu, colourItems, doneText, refusedItems, spaceMenu, spaceRows } from "./menu.js";

const chip = { terminal: "t1", pane: "p1", name: "build", title: "zsh", status: null };

describe("ageText", () => {
  test("is empty without a time and reads the time since a state began", () => {
    expect(ageText(null, 1000)).toBe("");
    expect(ageText(1000, 1000 + 3 * 60_000)).toBe("3 min");
    expect(ageText(0, 3_600_000 * 2)).toBe("2 h");
  });
  test("a time in the future reads as zero", () => {
    expect(ageText(5000, 1000)).toBe("0 s");
  });
});

describe("chipMenu", () => {
  test("offers show, window, rename and end, in that order", () => {
    expect(chipMenu(chip).map((item) => item.id)).toEqual(["show", "window", "rename", "end"]);
  });
  test("end runs terminal.kill only after a confirm text", () => {
    const end = chipMenu(chip).find((item) => item.id === "end");
    expect(end.act).toEqual({ do: "run", command: "terminal.kill", args: { terminal: "t1" } });
    expect(end.confirm).toContain("build");
  });
  test("rename targets the pane and starts from the current name", () => {
    const rename = chipMenu(chip).find((item) => item.id === "rename");
    expect(rename.act).toEqual({
      do: "rename",
      command: "pane.rename",
      args: { pane: "p1" },
      current: "build",
    });
  });
  test("show and window carry what a window needs", () => {
    const [show, window] = chipMenu(chip);
    expect(show.act).toEqual({ do: "show", chip: { terminal: "t1", title: "zsh", status: null } });
    expect(window.act.do).toBe("window");
  });
});

describe("spaceRows", () => {
  const spaces = [
    { id: "s1", name: "app", tabs: [{ id: "a" }, { id: "b" }] },
    { id: "s2", name: "other", tabs: [{ id: "c" }] },
  ];
  const panes = [
    { terminal: "t1", tab: "a" },
    { terminal: "t2", tab: "b" },
    { terminal: null, tab: "a" },
    { terminal: "t3", tab: "c" },
  ];
  test("names each wanted space and counts its terminals, not mod panes", () => {
    expect(spaceRows(["s1"], spaces, panes)).toEqual([{ id: "s1", name: "app", terminals: 2 }]);
  });
  test("drops a space that no longer exists", () => {
    expect(spaceRows(["gone", "s2"], spaces, panes).map((row) => row.id)).toEqual(["s2"]);
  });
});

describe("spaceMenu", () => {
  const one = [{ id: "s1", name: "app", terminals: 2 }];
  const two = [...one, { id: "s2", name: "app-2", terminals: 0 }];
  const line = { project: "app", folder: "/w/app" };

  test("a line with one space offers select, rename, colour, new, close and unregister", () => {
    expect(spaceMenu({ ...line, spaces: one }).map((item) => item.id)).toEqual([
      "select:s1",
      "rename:s1",
      "colour:s1",
      "new",
      "close:s1",
      "unregister",
    ]);
  });
  test("colour opens the picker for its space", () => {
    const item = spaceMenu({ ...line, spaces: one }).find((one) => one.id === "colour:s1");
    expect(item.act).toEqual({ do: "colours", space: "s1" });
  });
  test("the home space has no colour to pick", () => {
    const home = [{ id: "h", name: "~", terminals: 1 }];
    const items = spaceMenu({ project: null, folder: null, spaces: [...home, ...one] });
    const ids = items.map((item) => item.id);
    expect(ids).toContain("colour:s1");
    expect(ids).not.toContain("colour:h");
  });
  test("new starts a space in the line's folder", () => {
    const item = spaceMenu({ ...line, spaces: one }).find((one) => one.id === "new");
    expect(item.act).toEqual({
      do: "run",
      command: "space.new",
      args: { name: "app", folder: "/w/app", focus: false },
    });
  });
  test("a tile with no project cannot start a space", () => {
    const ids = spaceMenu({ project: null, folder: "/x", spaces: one }).map((item) => item.id);
    expect(ids).not.toContain("new");
  });
  test("with several spaces each item names its space", () => {
    const items = spaceMenu({ ...line, spaces: two });
    expect(items.find((item) => item.id === "rename:s2").label).toContain("app-2");
    expect(items.filter((item) => item.id.startsWith("close:"))).toHaveLength(2);
  });
  test("close confirms and says it ends the terminals", () => {
    const close = spaceMenu({ ...line, spaces: one }).find((item) => item.id === "close:s1");
    expect(close.act).toEqual({ do: "run", command: "space.close", args: { id: "s1" } });
    expect(close.confirm).toContain("ends its 2 terminals");
  });
  test("close counts one terminal in the singular", () => {
    const close = spaceMenu({ ...line, spaces: [{ id: "s", name: "n", terminals: 1 }] }).find(
      (item) => item.id === "close:s",
    );
    expect(close.confirm).toContain("ends its 1 terminal");
    expect(close.confirm).not.toContain("terminals");
  });
  test("select shows the space in main", () => {
    const item = spaceMenu({ ...line, spaces: one }).find((one) => one.id === "select:s1");
    expect(item.act).toEqual({ do: "run", command: "space.select", args: { id: "s1" } });
  });
  test("a line with no space offers new and unregister", () => {
    expect(spaceMenu({ ...line, spaces: [] }).map((item) => item.id)).toEqual(["new", "unregister"]);
  });
  test("a space in a main checkout offers new and open worktree, not remove", () => {
    const items = spaceMenu({
      ...line,
      spaces: [{ id: "s1", name: "app", terminals: 1, git: "main" }],
    });
    expect(items.map((item) => item.id)).toEqual([
      "select:s1",
      "rename:s1",
      "colour:s1",
      "new",
      "worktree:new",
      "worktree:open",
      "close:s1",
      "unregister",
    ]);
    expect(items.find((item) => item.id === "worktree:new").act).toEqual({
      do: "worktree",
      space: "s1",
      action: "new",
    });
  });
  test("a linked worktree space also offers remove worktree", () => {
    const items = spaceMenu({
      project: null,
      folder: null,
      omitSelect: true,
      spaces: [{ id: "s2", name: "feat", terminals: 1, git: "linked" }],
    });
    expect(items.map((item) => item.id)).toEqual([
      "rename:s2",
      "colour:s2",
      "worktree:new",
      "worktree:open",
      "worktree:remove:s2",
      "close:s2",
    ]);
    expect(items.find((item) => item.id === "worktree:remove:s2")).toMatchObject({
      label: "remove worktree",
      act: { do: "worktree", space: "s2", action: "remove" },
    });
  });
  test("a project with no open spaces yet still offers worktree actions via folder", () => {
    const items = spaceMenu({ ...line, git: "main", spaces: [] });
    expect(items.map((item) => item.id)).toEqual([
      "new",
      "worktree:new",
      "worktree:open",
      "unregister",
    ]);
    expect(items.find((item) => item.id === "worktree:open").act).toEqual({
      do: "worktree",
      folder: "/w/app",
      action: "open",
    });
  });
});

describe("colourItems", () => {
  test("offers each theme colour, and picking one sets it for the space", () => {
    const items = colourItems("s1");
    expect(items.map((item) => item.label)).toEqual(["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"]);
    expect(items[1].act).toEqual({ do: "colour", space: "s1", colour: "ansi3" });
  });
});

describe("chipMenu with a question", () => {
  test("leads with the question and one answer per option", () => {
    const items = chipMenu(chip, { kind: "question", question: "Which colour?", options: ["Red", "Blue"] });
    expect(items.slice(0, 3).map((item) => item.id)).toEqual(["question", "answer:0", "answer:1"]);
    expect(items[2].act).toMatchObject({ do: "answer", terminal: "t1", index: 1 });
    expect(items[3].id).toBe("show");
  });
});

describe("project registry items", () => {
  const rows = [{ id: "s1", name: "api", terminals: 1 }];
  const ids = (items) => items.map((item) => item.id);

  test("a tile in no project offers register only for a git checkout", () => {
    const tile = { project: null, folder: "/w/api", spaces: rows };
    expect(ids(spaceMenu({ ...tile, checkout: "/w/api" }))).toContain("register");
    expect(ids(spaceMenu({ ...tile, checkout: null }))).not.toContain("register");
    expect(ids(spaceMenu(tile))).not.toContain("register");
  });
  test("register calls ProjectAdd with the checkout and no tracker", () => {
    const item = spaceMenu({ project: null, folder: "/w/api", checkout: "/w/api", spaces: rows }).find(
      (one) => one.id === "register",
    );
    expect(item.act).toEqual({ do: "project", tag: "ProjectAdd", payload: { path: "/w/api" } });
  });
  test("a project's menu offers stop handling, never register", () => {
    const items = spaceMenu({ project: "api", folder: "/w/api", checkout: "/w/api", spaces: rows });
    expect(ids(items)).toContain("unregister");
    expect(ids(items)).not.toContain("register");
    expect(items.find((one) => one.id === "unregister").confirm).toContain("api");
    expect(items.find((one) => one.id === "unregister").act.payload).toEqual({
      name: "api",
      mode: "refuse",
    });
  });
  test("a refused add that wants a tracker offers each tracker", () => {
    const act = { do: "project", tag: "ProjectAdd", payload: { path: "/w/api" } };
    const items = refusedItems(act, "no tracker", "NoTracker");
    expect(ids(items)).toEqual(["refused", "tracker:tasks", "tracker:github", "tracker:linear"]);
    expect(items[1].act.payload).toEqual({ path: "/w/api", tracker: "tasks" });
  });
  test("a refused add that is not about the tracker offers nothing", () => {
    const act = { do: "project", tag: "ProjectAdd", payload: { path: "/w/api" } };
    expect(ids(refusedItems(act, "/w/api is not a git checkout", "Refused"))).toEqual(["refused"]);
  });
  test("a refused removal offers the drain once, and a drain refusal does not", () => {
    const act = { do: "project", tag: "ProjectRemove", payload: { name: "api", mode: "refuse" } };
    const items = refusedItems(act, "api has work under way", "WorkUnderWay");
    expect(ids(items)).toEqual(["refused", "drain"]);
    expect(items[1].act.payload).toEqual({ name: "api", mode: "drain" });
    const again = { ...act, payload: { name: "api", mode: "drain" } };
    expect(ids(refusedItems(again, "no", "Refused"))).toEqual(["refused"]);
  });
  test("doneText names what was done", () => {
    expect(doneText("ProjectAdd", { name: "api", tracker: "github" })).toContain("registered api");
    expect(doneText("ProjectRemove", { name: "api", outcome: "Draining" })).toContain("drains");
    expect(doneText("ProjectRemove", { name: "api", outcome: "Removed" })).toContain("no longer");
  });
});
