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
    openOverlay: (spec) => overlays.push(spec.key),
  }),
);
const { focusAgent, showTerminal } = await import("./show.js");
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
    expect(overlays).toEqual([
      terminalWindowSpec({ terminal: "t9", title: "worker" }).key,
    ]);
  });
});

describe("focusAgent", () => {
  test("focuses the agent's pane directly when known", () => {
    focusAgent({ terminal: "t7", pane: "p3" });
    expect(ran).toEqual([["pane.focus", { pane: "p3" }]]);
  });

  test("falls back to pane lookup and then terminal.peek for pane-less helpers", () => {
    focusAgent({ terminal: "t7", pane: null });
    focusAgent({ terminal: "h1", pane: null });
    expect(ran).toEqual([
      ["pane.focus", { pane: "p3" }],
      ["terminal.peek", { terminal: "h1" }],
    ]);
  });
});
