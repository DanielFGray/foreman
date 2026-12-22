// The same status feeds as Herdr's agents mod: agents() supplies the pane's
// seen/unseen state and time in status (since), and terminals() supplies live
// children and their parents.
import { checkoutOf } from "./floor.js";
import { ageText } from "./menu.js";

const HARNESSES = new Set(["claude", "codex", "pi", "opencode"]);

export const STATUS_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
export const STATUS_SECTIONS = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const urgencyOf = (status) => STATUS_RANK[status] ?? 0;

export const stripStatus = (listed, raw) => {
  const status = listed ?? raw;
  if (status === "error") return "blocked";
  if (status === "done" && listed == null) return "idle";
  return ["working", "blocked", "done"].includes(status) ? status : "idle";
};

const descendantsOf = (listed, terminals) => {
  const children = new Map();
  for (const terminal of terminals) {
    if (terminal.state !== "live" || !terminal.parent) continue;
    if (!children.has(terminal.parent)) children.set(terminal.parent, []);
    children.get(terminal.parent).push(terminal.address);
  }
  const found = new Set();
  const stack = listed.map((agent) => agent.address);
  while (stack.length > 0) {
    const parent = stack.pop();
    for (const child of children.get(parent) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      stack.push(child);
    }
  }
  return found;
};

export const stripAgents = (boxes, listed, terminals, panes) => {
  const agents = new Map(listed.map((agent) => [agent.address, agent]));
  const helpers = descendantsOf(listed, terminals);
  const paneAt = new Map(panes.map((pane) => [pane.terminal, pane]));
  const tasks = new Map(boxes.flatMap((box) => box.tokens.map((token) => [token.key, token])));
  const taskProject = new Map(boxes.flatMap((box) => box.tokens.map((token) => [token.key, box.project])));
  const liveByAddress = new Map(
    terminals.filter((terminal) => terminal.state === "live").map((terminal) => [terminal.address, terminal]),
  );
  const orderedTerminals = [];
  const seen = new Set();
  for (const agent of listed) {
    const terminal = liveByAddress.get(agent.address);
    if (terminal === undefined || seen.has(terminal.address)) continue;
    seen.add(terminal.address);
    orderedTerminals.push(terminal);
  }
  for (const terminal of terminals) {
    if (terminal.state !== "live" || seen.has(terminal.address)) continue;
    seen.add(terminal.address);
    orderedTerminals.push(terminal);
  }
  return orderedTerminals.flatMap((terminal) => {
    const agent = agents.get(terminal.address);
    const pane = paneAt.get(terminal.address);
    const program = agent?.program ?? terminal.program;
    const app = agent?.app ?? terminal.report?.app;
    const harness = app === "claude-code" ? "claude" : app;
    const isListed = agent !== undefined;
    const isHelper = helpers.has(terminal.address);
    if (!isListed && !isHelper && !HARNESSES.has(harness) && !HARNESSES.has(program?.key)) return [];

    const machine = terminal.address.includes("/") ? terminal.address.split("/")[0] : null;
    const folder = pane?.cwd ?? terminal.foreground?.cwd ?? terminal.cwd;
    const taskKey = terminal.labels?.["fm.task"] ?? null;
    const title = pane?.title || agent?.title || terminal.report?.title || program?.name || terminal.address;
    const project = taskProject.get(taskKey)
      ?? (machine === null ? (checkoutOf(boxes, folder)?.project ?? null) : null);
    return [{
      terminal: terminal.address,
      parent: terminal.parent ?? null,
      pane: pane?.pane ?? agent?.pane ?? null,
      machine,
      project,
      taskKey,
      taskTitle: tasks.get(taskKey)?.label ?? taskKey,
      status: stripStatus(agent?.status, terminal.status),
      since: agent?.since ?? null,
      space: agent?.space ?? null,
      spaceName: agent?.space_name ?? null,
      tab: agent?.tab ?? null,
      tabName: agent?.tab_name ?? null,
      // herdr keeps a pin as the terminal's `herdr.pinned` label (non-empty when
      // pinned); AgentInfo carries it only for terminals agents() lists.
      pinned: agent?.pinned ?? Boolean(terminal.labels?.["herdr.pinned"]),
      focused: Boolean(agent?.focused),
      seq: agent?.seq ?? 0,
      name: pane?.name || agent?.pane_name || terminal.name || title,
      title,
      reportedTitle: agent?.title || terminal.report?.title || title,
      program,
      model: terminal.report?.model ?? modelFlag(terminal.foreground?.argv) ?? modelFlag(terminal.argv),
      created: terminal.created_ms ?? null,
    }];
  });
};

const modelFlag = (argv) => {
  if (argv == null) return null;
  const at = argv.findIndex((arg) => arg === "--model" || arg === "-m");
  return (at < 0 ? argv.find((arg) => arg.startsWith("--model="))?.slice("--model=".length) : argv[at + 1]) ?? null;
};

// Shared list model for the side rail and top-bar strip.
export const agentRailModel = (entries, { sort = "status", tied = new Map() } = {}) => {
  const attentionState = (agent) => tied.has(agent.terminal) ? "blocked" : agent.status;

  const families = new Map();
  const byTerminal = new Map(entries.map((entry) => [entry.terminal, entry]));
  for (const entry of entries) {
    // A pinned agent has one placement in Pinned, never also under its parent.
    if (entry.pinned || !entry.parent || !byTerminal.has(entry.parent) || entry.parent === entry.terminal) continue;
    if (!families.has(entry.parent)) families.set(entry.parent, []);
    families.get(entry.parent).push(entry);
  }
  const tree = (parent, lead = [], seen = new Set([parent])) => {
    const members = families.get(parent) ?? [];
    return members.flatMap((child, index) => {
      if (seen.has(child.terminal)) return [];
      const last = index === members.length - 1;
      const nextSeen = new Set(seen);
      nextSeen.add(child.terminal);
      return [
        { agent: child, status: child.status, lines: [...lead, last ? "└" : "├"] },
        ...tree(child.terminal, [...lead, last ? "" : "│"], nextSeen),
      ];
    });
  };
  const helpers = new Map(entries.map((entry) => [entry.terminal, tree(entry.terminal)]));
  const nested = new Set([...helpers.values()].flatMap((kids) => kids.map((kid) => kid.agent.terminal)));
  const effectiveStatus = (entry) =>
    [attentionState(entry), ...helpers.get(entry.terminal).map(({ agent }) => {
      const state = attentionState(agent);
      return state === "done" ? "idle" : state;
    })]
      .reduce((top, next) => (urgencyOf(next) > urgencyOf(top) ? next : top), null);

  const top = entries
    .filter((entry) => entry.pinned || !nested.has(entry.terminal))
    .map((agent) => ({ agent, state: effectiveStatus(agent), helpers: helpers.get(agent.terminal) }));

  const byPriority = sort !== "space";
  if (byPriority) {
    top.sort((a, b) =>
      urgencyOf(b.state) - urgencyOf(a.state)
      || (b.agent.since ?? 0) - (a.agent.since ?? 0)
      || (b.agent.seq ?? 0) - (a.agent.seq ?? 0));
  }

  const pinned = top.filter((item) => item.agent.pinned);
  const rest = top.filter((item) => !item.agent.pinned);
  const groups = pinned.length > 0 ? [{ id: "pinned", label: "Pinned", state: null, space: null, members: pinned }] : [];
  const groupById = new Map(groups.map((group) => [group.id, group]));

  for (const item of rest) {
    const { agent, state } = item;
    const section = state ?? "idle";
    const spaceKey = agent.space ?? agent.project ?? "other";
    const id = byPriority ? `status-${section}` : `space-${spaceKey}`;
    const label = byPriority ? STATUS_SECTIONS[section] : (agent.spaceName ?? agent.project ?? "Other");
    const existing = groupById.get(id);
    if (existing) existing.members.push(item);
    else {
      const group = {
        id,
        label,
        state: byPriority ? section : null,
        space: byPriority ? null : (agent.space ?? null),
        members: [item],
      };
      groupById.set(id, group);
      groups.push(group);
    }
  }

  const ordered = groups.flatMap((group) => group.members);
  const order = ordered
    .flatMap(({ agent, helpers: kids }) => [agent, ...kids.map((kid) => kid.agent)])
    .filter((agent) => Boolean(agent.pane))
    .map((agent) => agent.terminal);

  return {
    sort: byPriority ? "status" : "space",
    ordered,
    order,
    groups,
    count: entries.length,
    needsCount: entries.filter((entry) => attentionState(entry) === "blocked").length,
  };
};

// Display text for where an agent lives: "space · tab" when known.
export const agentLocation = (agent) =>
  [agent.spaceName, agent.tabName].filter(Boolean).join(" · ") || null;

// Display text for foreman project and task context.
export const agentWorkLabel = (agent) =>
  [agent.project, agent.taskKey && agent.taskTitle && agent.taskTitle !== agent.taskKey
    ? `${agent.taskKey} ${agent.taskTitle}`
    : (agent.taskTitle ?? agent.taskKey)].filter(Boolean).join(" · ") || null;

// Shared tooltip text for both the rail and the collapsed top-bar icon strip.
export const agentTooltip = (agent, now) => {
  const location = agentLocation(agent);
  const age = ageText(agent.since, now);
  const state = agent.status === "blocked" ? "needs you" : agent.status;
  return [
    agent.name,
    location,
    agent.machine,
    agent.project,
    agent.taskTitle,
    agent.model ?? "Model unknown",
    age && `In status: ${age}`,
    state,
  ]
    .filter(Boolean)
    .join("\n");
};

// React to focus changes, including a project becoming known after loading.
// Clearing target leaves observed alone so a redraw cannot reopen the card.
export const followAgent = (state, agent) => {
  const observed = agent === undefined ? null : { terminal: agent.terminal, project: agent.project };
  if (observed?.terminal === state.observed?.terminal && observed?.project === state.observed?.project)
    return state;
  return { observed, target: observed === null ? state.target : agent.project === null ? null : agent.terminal };
};


// Match alerts to the live agent of their task. Every remaining alert owns
// an independent row, including tasks whose terminal is absent from the rail.
export const attentionOf = (boxes, alerts, entries) => {
  const tokens = new Map(boxes.flatMap((box) => box.tokens.map((token) => [token.key, token])));
  const terminals = new Set(entries.map((agent) => agent.terminal));
  const tied = new Map();
  const other = [];
  for (const [index, alert] of alerts.entries()) {
    const token = tokens.get(alert.key);
    const item = { alert, token, id: `rail-alert-${index}` };
    // Foreman's terminal is authoritative. For an undrawn task, a unique
    // labelled live agent is sufficient to locate its attention row.
    const matches = alert.key == null ? [] : entries.filter((agent) => agent.taskKey === alert.key);
    const terminal = token?.terminal ?? (matches.length === 1 ? matches[0].terminal : null);
    if (!terminals.has(terminal)) {
      other.push(item);
      continue;
    }
    const list = tied.get(terminal) ?? [];
    list.push(item);
    tied.set(terminal, list);
  }
  return { tied, other };
};
