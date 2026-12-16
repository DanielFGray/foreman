// The same status feeds as Herdr's agents mod: agents() supplies the pane's
// seen/unseen state, and terminals() supplies live children and their parents.
import { checkoutOf } from "./floor.js";

const HARNESSES = new Set(["claude", "codex", "pi", "opencode"]);

export const stripStatus = (listed, raw) => {
  const status = listed ?? raw;
  if (status === "error") return "blocked";
  if (status === "done" && listed == null) return "idle";
  return ["working", "blocked", "done"].includes(status) ? status : "idle";
};

export const stripAgents = (boxes, listed, terminals, panes) => {
  const agents = new Map(listed.map((agent) => [agent.address, agent]));
  const paneAt = new Map(panes.map((pane) => [pane.terminal, pane]));
  const tasks = new Map(boxes.flatMap((box) => box.tokens.map((token) => [token.key, token])));
  return terminals.flatMap((terminal) => {
    if (terminal.state !== "live" || terminal.address.includes("/")) return [];
    const agent = agents.get(terminal.address);
    const pane = paneAt.get(terminal.address);
    const program = agent?.program ?? terminal.program;
    const app = agent?.app ?? terminal.report?.app;
    const harness = app === "claude-code" ? "claude" : app;
    if (!HARNESSES.has(harness) && !HARNESSES.has(program?.key)) return [];

    const folder = pane?.cwd ?? terminal.foreground?.cwd ?? terminal.cwd;
    const taskKey = terminal.labels?.["fm.task"] ?? null;
    const title = pane?.title || agent?.title || terminal.report?.title || program?.name || terminal.address;
    return [{
      terminal: terminal.address,
      parent: terminal.parent,
      pane: pane?.pane ?? agent?.pane ?? null,
      project: checkoutOf(boxes, folder)?.project ?? null,
      taskKey,
      taskTitle: tasks.get(taskKey)?.label ?? taskKey,
      status: stripStatus(agent?.status, terminal.status),
      name: pane?.name || agent?.pane_name || terminal.name || title,
      title,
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

export const stripGroups = (boxes, agents) => {
  const byProject = new Map();
  const byTerminal = new Map(agents.map((agent) => [agent.terminal, agent]));
  const children = new Map();
  for (const agent of agents) {
    const parent = byTerminal.get(agent.parent);
    const siblings = parent && parent.project === agent.project ? children : byProject;
    const key = siblings === children ? parent.terminal : agent.project;
    if (!siblings.has(key)) siblings.set(key, []);
    siblings.get(key).push(agent);
  }
  const branch = (agent, child) => [
    { ...agent, child },
    ...(children.get(agent.terminal) ?? []).flatMap((kid) => branch(kid, true)),
  ];
  return [null, ...boxes.map((box) => box.project)].flatMap((project) => {
    const roots = byProject.get(project);
    return roots === undefined ? [] : [{ project, members: roots.flatMap((agent) => branch(agent, false)) }];
  });
};

// React to focus changes, including a project becoming known after loading.
// Clearing target leaves observed alone so a redraw cannot reopen the card.
export const followAgent = (state, agent) => {
  const observed = agent === undefined ? null : { terminal: agent.terminal, project: agent.project };
  if (observed?.terminal === state.observed?.terminal && observed?.project === state.observed?.project)
    return state;
  return { observed, target: observed === null ? state.target : agent.project === null ? null : agent.terminal };
};
