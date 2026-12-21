import { beforeEach, describe, expect, mock, test } from "bun:test";
import { gpuiBase, gpuiKit, herdr, renderElements } from "../foreman/gpui-stub.js";

// Records what showTerminal asks of herdr in a layout that shows terminals in main.
let paneList = [];
let agentList = [];
let terminalList = [];
let spaceList = [];
let currentProps = {};
let sharedState = {};
let hcReply = async () => ({ code: 1, stdout: "", stderr: "" });
let execReply = async () => ({ code: 1, stdout: "", stderr: "" });
const ran = [];
const overlays = [];
const closedOverlays = [];
const hcCalls = [];
const execCalls = [];
mock.module(
  "herdr",
  herdr({
    layoutOptions: () => ({ factory_terminals: "main" }),
    panes: () => paneList,
    agents: () => agentList,
    terminals: () => terminalList,
    spaces: () => spaceList,
    props: () => currentProps,
    shared: (key) => sharedState[key],
    setShared: (key, value) => {
      sharedState[key] = value;
    },
    hc: (args) => {
      hcCalls.push(args);
      return hcReply(args);
    },
    exec: (cmd, args, opts) => {
      execCalls.push([cmd, args, opts]);
      return execReply(cmd, args, opts);
    },
    run: (command, args) => ran.push([command, args]),
    openOverlay: (spec) => overlays.push(spec),
    closeOverlay: (id) => closedOverlays.push(id),
  }),
);
mock.module("gpui-kit", gpuiKit);
mock.module("gpui-base", gpuiBase);
mock.module("websocket", () => ({ WebSocket: {} }));
const { agentRailView } = await import("./agent-rail-view.js");
const { chromeBar } = await import("./chrome-bar.js");
const { chipMenu, menuSize } = await import("./menu.js");
const { menuView } = await import("./menu-view.js");
const { focusAgent, openMenu, openSpaceMenu, openTerminalMenu, showTerminal, SPACE_PROBE_TIMEOUT_MS } = await import("./show.js");
const { terminalWindowSpec } = await import("./windows.js");

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

beforeEach(() => {
  ran.length = 0;
  overlays.length = 0;
  closedOverlays.length = 0;
  hcCalls.length = 0;
  execCalls.length = 0;
  paneList = [{ pane: "p3", terminal: "t7" }];
  agentList = [];
  terminalList = [];
  spaceList = [];
  currentProps = {};
  sharedState = {};
  hcReply = async () => ({ code: 1, stdout: "", stderr: "" });
  execReply = async () => ({ code: 1, stdout: "", stderr: "" });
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

  test("openSpaceMenu probes git checkout state and adds worktree actions for linked worktrees", async () => {
    spaceList = [
      { id: "s1", name: "feat", folder: "/home/u/.herdr/worktrees/app/feat", machine: "box", tabs: [{ id: "tab1" }] },
    ];
    paneList = [{ pane: "p1", tab: "tab1", terminal: "t1", cwd: "/home/u/.herdr/worktrees/app/feat" }];
    execReply = async (_cmd, args) => {
      if (args.includes("--show-toplevel")) return { code: 0, stdout: "/home/u/.herdr/worktrees/app/feat\n", stderr: "" };
      if (args.includes("--git-common-dir")) return { code: 0, stdout: "/home/u/build/app/.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    await openSpaceMenu({ title: "feat", ids: ["s1"], omitSelect: true });
    expect(execCalls.every(([, , opts]) => opts.on === "box" && opts.timeout === SPACE_PROBE_TIMEOUT_MS)).toBe(true);
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.items.map((item) => item.id)).toEqual([
      "rename:s1",
      "colour:s1",
      "worktree:new",
      "worktree:open",
      "worktree:remove:s1",
      "close:s1",
    ]);
  });

  test("openSpaceMenu still opens the menu without worktree items when the git probe fails or times out", async () => {
    spaceList = [{ id: "s1", name: "remote", folder: "/w/app", machine: "slow-box", tabs: [{ id: "tab1" }] }];
    paneList = [{ pane: "p1", tab: "tab1", terminal: "t1", cwd: "/w/app" }];
    execReply = async () => {
      throw new Error("timed out");
    };
    await openSpaceMenu({ title: "remote", ids: ["s1"] });
    expect(execCalls.every(([, , opts]) => opts.timeout === SPACE_PROBE_TIMEOUT_MS)).toBe(true);
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.items.map((item) => item.id)).toEqual(["select:s1", "rename:s1", "colour:s1", "close:s1"]);
  });

  test("openSpaceMenu offers worktree items for a project with no open spaces from its folder", async () => {
    execReply = async (_cmd, args) => {
      if (args.includes("--show-toplevel")) return { code: 0, stdout: "/w/app\n", stderr: "" };
      if (args.includes("--git-common-dir")) return { code: 0, stdout: "/w/app/.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    await openSpaceMenu({ title: "app", project: "app", folder: "/w/app", ids: [] });
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.items.map((item) => item.id)).toEqual([
      "new",
      "worktree:new",
      "worktree:open",
      "unregister",
    ]);
    expect(overlays[0].props.items.find((item) => item.id === "worktree:new").act).toEqual({
      do: "worktree",
      folder: "/w/app",
      action: "new",
    });
  });

  test("openSpaceMenu offers register for a tile in no project only when folder is the checkout root", async () => {
    spaceList = [{ id: "s1", name: "app", folder: "/w/app", tabs: [] }];
    execReply = async (_cmd, args) => {
      if (args.includes("--show-toplevel")) return { code: 0, stdout: "/w/app\n", stderr: "" };
      if (args.includes("--git-common-dir")) return { code: 0, stdout: "/w/app/.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    await openSpaceMenu({ title: "app", project: null, folder: "/w/app", ids: ["s1"] });
    expect(overlays[0].props.items.map((item) => item.id)).toContain("register");

    overlays.length = 0;
    await openSpaceMenu({ title: "sub", project: null, folder: "/w/app/sub", ids: ["s1"] });
    expect(overlays[0].props.items.map((item) => item.id)).not.toContain("register");
  });

  test("openSpaceMenu drops a stale git probe when another menu opens meanwhile", async () => {
    spaceList = [{ id: "s1", name: "app", folder: "/w/app", tabs: [] }];
    const pendingResolvers = [];
    execReply = () => new Promise((resolve) => pendingResolvers.push(resolve));
    const pending = openSpaceMenu({ title: "app", ids: ["s1"] });
    openMenu("newer", [{ id: "show", label: "show", act: { do: "none" } }]);
    for (const resolve of pendingResolvers) resolve({ code: 1, stdout: "", stderr: "" });
    await pending;
    expect(overlays.map((spec) => spec.props.title)).toEqual(["newer"]);
  });
});

describe("rendered agent rail attention", () => {
  const theme = { foreground: "#ffffff", surface: "#222222", blocked: "#ff0000",
    muted: "#aaaaaa", border: "#333333", accent: "#444444", hover: "#555555" };
  const cx = { notify() {}, stop_propagation() {} };
  const all = (node) => typeof node === "object" && node !== null
    ? [node, ...node.items.flatMap(all)] : [];
  const words = (node) => typeof node === "string" ? node : node.items.map(words).join(" ");
  const at = (tree, id) => all(tree).find((node) => node.attributes.id === id);
  const click = (tree, id) => at(tree, id).attributes.on_click({}, cx);
  const agent = (address, status, taskKey) => {
    const program = { key: "codex", name: "Codex" };
    agentList.push({ address, program, status, title: "Approve deployment", space_name: "Build", since: Date.now() - 60000 });
    terminalList.push({ address, program, state: "live", status, labels: { "fm.task": taskKey } });
  };
  const rail = (boxes = [], alerts = []) => {
    const view = {
      factory: { boxes, alerts }, railCollapsed: false, railIdleOpen: false,
      railFolded: new Set(), needsOpen: new Set(), flash: null,
      askOf: () => undefined, askCard: () => [],
      actions: () => { throw new Error("unexpected task action"); },
    };
    return () => renderElements(() => agentRailView(theme, view));
  };
  const alert = (key) => ({ key, text: "Review needed", detail: "Inspect changes", actions: [] });

  test("an unparsed blocked wait expands original agent identity and opens the terminal", () => {
    agent("t7", "blocked");
    paneList = [{ pane: "p3", terminal: "t7", name: "Renamed pane", title: "Pane title" }];
    const render = rail();
    expect(words(at(render(), "rail-need-t7"))).toContain("Waiting: Codex: Approve deployment");
    click(render(), "rail-agent-t7");
    const expanded = render();
    expect(words(at(expanded, "rail-need-t7-details"))).toContain("Codex: Approve deployment Build");
    click(expanded, "rail-need-t7-open");
    expect(ran).toEqual([["pane.focus", { pane: "p3" }]]);
  });

  test("an independent task alert opens a pane-less terminal on its first click", () => {
    const render = rail([{ tokens: [{ key: "ts-a", terminal: "t9", label: "Review" }] }], [alert("ts-a")]);
    click(render(), "rail-alert-0-row-terminal");
    expect(overlays.map((spec) => spec.key)).toEqual(["factory/ts-a"]);
    expect(ran).toEqual([]);
  });

  test("an undrawn task's sole labelled agent groups under attention with its real status", () => {
    agent("t7", "working", "ts-a");
    const render = rail([], [alert("ts-a")]);
    const collapsed = render();
    expect(at(collapsed, "rail-section-status-blocked")).toBeDefined();
    expect(at(collapsed, "rail-section-status-working")).toBeUndefined();
    expect(at(collapsed, "rail-agent-t7").attributes.tooltip).toContain("In status: 1 min");
    expect(at(collapsed, "rail-agent-t7").attributes.tooltip).toContain("working");
    expect(at(collapsed, "rail-agent-t7").attributes.tooltip).not.toContain("needs you");
    click(collapsed, "rail-agent-t7");
    const expanded = render();
    expect(words(at(expanded, "rail-alert-0"))).toContain("Inspect changes");
    click(expanded, "rail-need-t7-terminal");
    expect(ran).toEqual([["pane.focus", { pane: "p3" }]]);
  });

  test("foreman's selected terminal wins over another labelled agent", () => {
    agent("t7", "working", "ts-a");
    agent("t8", "working", "ts-a");
    const render = rail([{ tokens: [{ key: "ts-a", terminal: "t8" }] }], [alert("ts-a")]);
    expect(at(render(), "rail-need-t7")).toBeUndefined();
    click(render(), "rail-need-t8-terminal");
    expect(ran).toEqual([["terminal.peek", { terminal: "t8" }]]);
  });

  test("right-clicking a space group header in the agent rail opens that space's menu", async () => {
    sharedState["agents.sort"] = "grouped";
    spaceList = [{ id: "s1", name: "alpha", active: false, folder: "/w/app", tabs: [] }];
    agentList.push({
      address: "t7",
      program: { key: "codex", name: "Codex" },
      status: "working",
      space: "s1",
      space_name: "alpha",
      since: Date.now() - 1000,
    });
    terminalList.push({ address: "t7", program: { key: "codex", name: "Codex" }, state: "live", status: "working" });
    execReply = async (_cmd, args) => {
      if (args.includes("--show-toplevel")) return { code: 0, stdout: "/w/app\n", stderr: "" };
      if (args.includes("--git-common-dir")) return { code: 0, stdout: "/w/app/.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    const tree = rail()();
    const header = at(tree, "rail-section-space-s1");
    expect(header.attributes.on_mouse_down?.right).toBeFunction();
    header.attributes.on_mouse_down.right({}, cx);
    await flush();
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.title).toBe("alpha");
    expect(overlays[0].props.items.map((item) => item.id)).toEqual([
      "select:s1",
      "rename:s1",
      "colour:s1",
      "worktree:new",
      "worktree:open",
      "close:s1",
    ]);
  });
});

describe("worktree and space entry points", () => {
  const theme = {
    foreground: "#ffffff",
    surface: "#222222",
    popover: "#222222",
    blocked: "#ff0000",
    muted: "#aaaaaa",
    border: "#333333",
    accent: "#444444",
    hover: "#555555",
  };
  const cx = { notify() {}, stop_propagation() {} };
  const all = (node) => (typeof node === "object" && node !== null ? [node, ...node.items.flatMap(all)] : []);
  const at = (tree, id) => all(tree).find((node) => node.attributes.id === id);

  test("clicking and right-clicking the window bar's active-space chip opens its menu without select", async () => {
    spaceList = [{ id: "s1", name: "app", active: true, branch: "main", folder: "/w/app", tabs: [] }];
    execReply = async (_cmd, args) => {
      if (args.includes("--show-toplevel")) return { code: 0, stdout: "/w/app\n", stderr: "" };
      if (args.includes("--git-common-dir")) return { code: 0, stdout: "/w/app/.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    const view = { panels: { space: undefined, pending: null }, hud: null, connection: "offline" };
    const tree = renderElements(() => chromeBar(theme, view));
    const chip = at(tree, "space-menu");
    expect(chip).toBeDefined();

    chip.attributes.on_click({}, cx);
    await flush();
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.title).toBe("app");
    expect(overlays[0].props.items.map((item) => item.id)).toEqual([
      "rename:s1",
      "colour:s1",
      "worktree:new",
      "worktree:open",
      "close:s1",
    ]);

    overlays.length = 0;
    chip.attributes.on_mouse_down.right({}, cx);
    await flush();
    expect(overlays).toHaveLength(1);
    expect(overlays[0].props.title).toBe("app");
  });

  test("menuView pick with act.do === 'worktree' opens herdr-app's worktree dialog without do", () => {
    currentProps = {
      overlay: "ov-menu",
      title: "app",
      items: [
        { id: "worktree:open", label: "open worktree", act: { do: "worktree", space: "s1", action: "open" } },
      ],
    };
    const view = { armed: null, renaming: null, colouring: null, after: null, calling: false };
    const tree = renderElements(() => menuView(theme, view));
    at(tree, "menu-worktree:open").attributes.on_click({}, cx);
    expect(closedOverlays).toEqual(["ov-menu"]);
    expect(overlays).toEqual([
      {
        mod: "worktree",
        kind: "dialog",
        width: 560,
        height: 480,
        props: { space: "s1", action: "open" },
      },
    ]);
    expect("do" in overlays[0].props).toBe(false);
  });
});
