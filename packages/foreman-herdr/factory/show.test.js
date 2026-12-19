import { beforeEach, describe, expect, mock, test } from "bun:test";
import { herdr } from "../foreman/gpui-stub.js";

// Records what showTerminal asks of herdr in a layout that shows terminals in main.
let paneList = [];
const ran = [];
const overlays = [];
mock.module(
  "herdr",
  herdr({
    layoutOptions: () => ({ factory_terminals: "main" }),
    panes: () => paneList,
    run: (command, args) => ran.push([command, args]),
    openOverlay: (spec) => overlays.push(spec),
  }),
);
const { chipMenu, menuSize } = await import("./menu.js");
const { focusAgent, openMenu, openTerminalMenu, showTerminal } = await import("./show.js");
const { terminalWindowSpec } = await import("./windows.js");

beforeEach(() => {
  ran.length = 0;
  overlays.length = 0;
  paneList = [{ pane: "p3", terminal: "t7" }];
});

describe("showTerminal under the main placement", () => {
  // An agent shown from the floor must move herdr's focus: `agent.focus` alone
  // does nothing in a layout with no agent block.
  test("focuses the pane that holds an agent", () => {
    showTerminal({ terminal: "t7", title: "codex", status: "working" });
    expect(ran).toEqual([["pane.focus", { pane: "p3" }]]);
    expect(overlays).toEqual([]);
  });

  test("opens a window for a terminal no pane holds", () => {
    showTerminal({ terminal: "t9", title: "worker", status: "working" });
    expect(ran).toEqual([]);
    expect(overlays.map((spec) => spec.key)).toEqual([
      terminalWindowSpec({ terminal: "t9", title: "worker" }).key,
    ]);
  });
});

describe("focusAgent", () => {
  test("focuses the agent's pane directly when known", () => {
    focusAgent({ terminal: "t7", pane: "p3" });
    expect(ran).toEqual([["pane.focus", { pane: "p3" }]]);
  });

  test("peeks a pane-less helper terminal", () => {
    focusAgent({ terminal: "h1", pane: null });
    expect(ran).toEqual([["terminal.peek", { terminal: "h1" }]]);
  });
});

describe("openTerminalMenu and openMenu", () => {
  test("sizes the popup from the item count and includes the agent's ask", () => {
    const agent = { terminal: "t7", pane: "p3", name: "Login", title: "codex", status: "blocked" };
    const ask = { kind: "question", question: "Ship it?", options: ["Yes", "No"] };
    openTerminalMenu(agent, ask);
    const expectedItems = chipMenu(agent, ask);
    expect(overlays).toHaveLength(1);
    const spec = overlays[0];
    expect(spec.mod).toBe("factory");
    expect(spec.kind).toBe("popup");
    expect(Number.isFinite(spec.width)).toBe(true);
    expect(Number.isFinite(spec.height)).toBe(true);
    expect({ width: spec.width, height: spec.height }).toEqual(menuSize(expectedItems.length));
    expect(spec.props).toEqual({
      part: "menu",
      title: "Login",
      items: expectedItems,
      url: undefined,
    });
    expect(spec.props.items.slice(0, 3).map((item) => item.id)).toEqual([
      "question",
      "answer:0",
      "answer:1",
    ]);
  });

  test("sizes and passes url when an item makes a project call", () => {
    const items = [
      { id: "register", label: "Register", act: { do: "project", tag: "ProjectAdd", payload: {} } },
    ];
    openMenu("app", items, "ws://127.0.0.1:7341/rpc");
    expect(overlays).toHaveLength(1);
    const spec = overlays[0];
    expect({ width: spec.width, height: spec.height }).toEqual(menuSize(1, true));
    expect(spec.props.url).toBe("ws://127.0.0.1:7341/rpc");
  });
});
