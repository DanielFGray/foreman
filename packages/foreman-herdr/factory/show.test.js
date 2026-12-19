import { beforeEach, describe, expect, mock, test } from "bun:test";
import { herdr } from "../foreman/gpui-stub.js";

// Records what showTerminal asks of herdr in a layout that shows terminals in main.
let paneList = [];
let agentList = [];
let hcReply = async () => ({ code: 1, stdout: "", stderr: "" });
const ran = [];
const overlays = [];
const hcCalls = [];
mock.module(
  "herdr",
  herdr({
    layoutOptions: () => ({ factory_terminals: "main" }),
    panes: () => paneList,
    agents: () => agentList,
    hc: (args) => {
      hcCalls.push(args);
      return hcReply(args);
    },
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
  hcCalls.length = 0;
  paneList = [{ pane: "p3", terminal: "t7" }];
  agentList = [];
  hcReply = async () => ({ code: 1, stdout: "", stderr: "" });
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
  const chip = { terminal: "t7", pane: "p3", name: "Login", title: "claude", status: "blocked" };
  const waiting = { address: "t7", app: "claude-code", status: "blocked", since: 1000 };
  const asked = async () => ({
    code: 0,
    stdout: JSON.stringify({ status: { kind: "question", msg: "answer: Ship it? (Yes · No)", state: "blocked" } }),
    stderr: "",
  });

  // The menu reads the question as it opens, so the rail, which keeps no
  // question state, offers the same answers as the floor.
  test("reads a waiting agent's question and sizes the popup from the item count", async () => {
    agentList = [waiting];
    hcReply = asked;
    await openTerminalMenu(chip);
    const ask = { kind: "question", question: "Ship it?", options: ["Yes", "No"] };
    const expectedItems = chipMenu(chip, ask);
    expect(hcCalls).toEqual([["get", "t7", "--json"]]);
    expect(overlays).toHaveLength(1);
    const spec = overlays[0];
    expect(spec.mod).toBe("factory");
    expect(spec.kind).toBe("popup");
    expect(Number.isFinite(spec.width)).toBe(true);
    expect(Number.isFinite(spec.height)).toBe(true);
    expect({ width: spec.width, height: spec.height }).toEqual(menuSize(expectedItems.length));
    expect(spec.props).toEqual({ part: "menu", title: "Login", items: expectedItems, url: undefined });
    expect(spec.props.items.slice(0, 3).map((item) => item.id)).toEqual([
      "question",
      "answer:0",
      "answer:1",
    ]);
  });

  test("reads nothing for an agent that waits on no one", async () => {
    agentList = [{ ...waiting, status: "working" }];
    hcReply = asked;
    await openTerminalMenu(chip);
    expect(hcCalls).toEqual([]);
    expect(overlays[0].props.items).toEqual(chipMenu(chip, null));
  });

  test("opens without a question when hc cannot read one", async () => {
    agentList = [waiting];
    hcReply = async () => {
      throw new Error("hc is gone");
    };
    await openTerminalMenu(chip);
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.items).toEqual(chipMenu(chip, null));
  });

  // A remote agent's read can take long enough for a second right-click.
  test("a read that ends after a later right-click opens nothing", async () => {
    const other = { ...chip, terminal: "t8", name: "Other" };
    agentList = [waiting, { ...waiting, address: "t8" }];
    const replies = new Map();
    hcReply = (args) => new Promise((resolve) => replies.set(args[1], resolve));
    const first = openTerminalMenu(chip);
    const second = openTerminalMenu(other);
    replies.get("t8")(await asked());
    await second;
    replies.get("t7")(await asked());
    await first;
    expect(overlays.map((spec) => spec.props.title)).toEqual(["Other"]);
  });

  test("a read that ends after another menu opens opens nothing", async () => {
    agentList = [waiting];
    let reply;
    hcReply = () => new Promise((resolve) => (reply = resolve));
    const opening = openTerminalMenu(chip);
    openMenu("latest", [{ id: "show", label: "show", act: { do: "none" } }]);
    reply({ code: 1, stdout: "", stderr: "" });
    await opening;
    expect(overlays.map((spec) => spec.props.title)).toEqual(["latest"]);
  });

  // The answer items stay safe to show: `sendAnswer` reads the screen and
  // refuses an ask the terminal no longer shows.
  test("shows the question read even if the agent moves on while it reads", async () => {
    agentList = [waiting];
    let reply;
    hcReply = () => new Promise((resolve) => (reply = resolve));
    const opening = openTerminalMenu(chip);
    agentList = [{ ...waiting, status: "working" }];
    reply(await asked());
    await opening;
    expect(overlays[0].props.items.map((item) => item.id).slice(0, 3)).toEqual([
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
