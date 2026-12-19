import { describe, expect, test } from "bun:test";
import { folderOf, headerInk, paneMenu, paneName } from "./pane.js";

describe("paneName", () => {
  test("a name the operator gave wins", () => {
    expect(paneName({ name: "api", title: "zsh", program: { name: "Zsh" } })).toBe("api");
  });

  test("an agent names itself after its program", () => {
    expect(paneName({ title: "Fixing bug", program: { name: "Claude", agent: true } })).toBe("Claude");
  });

  test("a terminal address is not a name", () => {
    expect(paneName({ title: "t16", terminal: "t16", program: { name: "Zsh", shell: true } })).toBe("Zsh");
  });

  test("falls back to the word terminal", () => {
    expect(paneName({ title: "t16", terminal: "t16" })).toBe("terminal");
  });
});

describe("folderOf", () => {
  test("shortens the home folder to ~", () => {
    expect(folderOf("/home/user/projects/example", "/home/user")).toBe("~/projects/example");
    expect(folderOf("/home/user", "/home/user")).toBe("~");
  });

  test("leaves a folder outside home as it is, and an unknown folder empty", () => {
    expect(folderOf("/srv/app", "/home/user")).toBe("/srv/app");
    expect(folderOf(undefined, "/home/user")).toBe("");
  });
});

describe("headerInk", () => {
  test("dark ink on a light program background, light ink on a dark one", () => {
    const base = { background: "#000000", foreground: "#ffffff" };
    expect(headerInk(base, "#ffffff").foreground).toBe("#000000");
    expect(headerInk(base, "#101010").foreground).toBe("#ffffff");
  });
});

describe("paneMenu", () => {
  const labels = (items) => items.map((item) => item.label);

  test("a pane in a tab offers the split, zoom, move and close actions", () => {
    expect(labels(paneMenu({ pane: "p1", terminal: "t1", name: "api", inTab: true }))).toEqual([
      "Rename",
      "Split right",
      "Split down",
      "Zoom",
      "Move to space…",
      "Send right-clicks to pane",
      "Close pane",
    ]);
  });

  test("a terminal shown outside a tab has no pane actions, only the right-click route", () => {
    expect(labels(paneMenu({ pane: "block-1", terminal: "t1", name: "api", inTab: false }))).toEqual([
      "Send right-clicks to pane",
    ]);
  });

  test("a terminal that routes right-clicks to the program offers the Herdr menu back", () => {
    const items = paneMenu({ pane: "p1", terminal: "t1", name: "api", inTab: true, toProgram: true });
    expect(items.find((item) => item.id === "right-click").label).toBe("Use Herdr right-click menu");
  });

  test("a sub-agent offers to go back under its parent", () => {
    const items = paneMenu({ pane: "p1", terminal: "t1", name: "api", inTab: true, parent: "claude-main" });
    expect(items.find((item) => item.id === "send-back").label).toBe("Send back to claude-main");
  });

  test("each action carries the pane it acts on", () => {
    const items = paneMenu({ pane: "p1", terminal: "t1", name: "api", inTab: true });
    expect(items.find((item) => item.id === "split-right").act).toEqual({
      do: "run",
      command: "pane.split",
      args: { direction: "right", pane: "p1" },
    });
    expect(items.find((item) => item.id === "rename").act).toEqual({
      do: "rename",
      command: "pane.rename",
      args: { pane: "p1" },
      current: "api",
    });
    expect(items.find((item) => item.id === "move").act).toEqual({ do: "move", terminal: "t1", pane: "p1" });
  });

  test("a mod pane has no terminal, so it offers no move, right-click routing or send back", () => {
    const items = paneMenu({ pane: "p1", terminal: null, name: "sheet", inTab: true, parent: "claude-main" });
    expect(labels(items)).toEqual(["Rename", "Split right", "Split down", "Zoom", "Close pane"]);
  });
});
