// Finding and triaging what is on the floor, as pure functions so `bun test`
// runs them: the fuzzy switcher's items and ranking, and the top bar's counts
// of agents by what they need. Both end in a set of lit ids (`litOf`): task
// keys and terminal ids the floor keeps bright while it dims everything else.
import { needsYouOf } from "./floor.js";

// The items matching `query`, best first, as `{ item, score }`. Each
// whitespace-separated word of the query must be a subsequence of `item.text`
// (case ignored); an empty query keeps every item in order. A word scores
// higher for a hit at the start of the text, at the start of a word, and for
// letters in a run; equal scores keep the input order.
export const fuzzyRank = (query, items) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.map((item) => ({ item, score: 0 }));
  return items
    .map((item, order) => {
      const text = item.text.toLowerCase();
      const scores = words.map((word) => scoreOf(word, text));
      return scores.includes(null)
        ? null
        : { item, score: scores.reduce((sum, score) => sum + score, 0), order };
    })
    .filter((hit) => hit !== null)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map(({ item, score }) => ({ item, score }));
};

// The best score of `word` as a subsequence of `text`, trying each place its
// first letter stands; null when it is none.
const scoreOf = (word, text) => {
  let best = null;
  for (let start = text.indexOf(word[0]); start >= 0; start = text.indexOf(word[0], start + 1)) {
    let score = 0;
    let previous = -2;
    let from = start;
    for (const letter of word) {
      const at = text.indexOf(letter, from);
      if (at < 0) {
        score = null;
        break;
      }
      score +=
        10 +
        (at === previous + 1 ? 30 : 0) +
        (at === 0 ? 30 : isWordStart(text, at) ? 20 : 0) -
        (previous < 0 ? 0 : Math.min(5, at - previous - 1));
      previous = at;
      from = at + 1;
    }
    if (score !== null && (best === null || score > best)) best = score;
  }
  return best;
};

const isWordStart = (text, at) => at === 0 || !/[a-z0-9]/.test(text[at - 1]);

// How long ago `since` (epoch ms) was, in its largest whole unit, or null when unknown.
export const ageOf = (since, now) => {
  if (since === null || since === undefined) return null;
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
};

// Each terminal's project name, from `handsOf`: a project's chips, or an
// unplaced tile's name.
export const projectsOf = (hands) => {
  const projects = new Map();
  for (const [project, chips] of hands.byProject)
    for (const chip of chips) projects.set(chip.terminal, project);
  for (const tile of hands.unplaced)
    for (const chip of tile.chips) projects.set(chip.terminal, tile.name);
  return projects;
};

const STATUS_OF_STATE = {
  running: "working",
  blocked: "blocked",
  landed: "done",
  ended: "done",
};

// What the switcher lists, each once: every task token, every herdr agent that
// is not a task's, every other terminal, every space. An item has `kind`
// ("task", "agent", "terminal", "space"), `id`, `name`, `project`, `status`
// (a herdr status or null), `since`, the `key`, `terminal` and `space` it
// shows by, `lights` (what the floor keeps bright for it) and `text` (what the
// query matches). `projects` is `projectsOf`.
export const switcherItems = ({ agents, panes, spaces, factory, projects }) => {
  const tokens = factory.boxes.flatMap((box) => box.tokens);
  const taskTerminals = new Set(tokens.map((token) => token.terminal).filter((t) => t !== null));
  const agentTerminals = new Set(agents.map((agent) => agent.address));
  const make = (fields) => ({
    key: null,
    terminal: null,
    space: null,
    since: null,
    status: null,
    project: null,
    ...fields,
    text: [fields.name, fields.project, ...(fields.words ?? [])].filter(Boolean).join(" "),
  });
  return [
    ...tokens.map((token) =>
      make({
        kind: "task",
        id: `task:${token.key}`,
        name: `${token.key} ${token.label}`,
        project: token.project,
        status: STATUS_OF_STATE[token.state] ?? "idle",
        key: token.key,
        terminal: token.terminal,
        lights: token.terminal === null ? [token.key] : [token.key, token.terminal],
      }),
    ),
    ...agents
      .filter((agent) => !taskTerminals.has(agent.address))
      .map((agent) =>
        make({
          kind: "agent",
          id: `terminal:${agent.address}`,
          name: agent.pane_name ?? agent.title,
          project: projects.get(agent.address) ?? agent.space_name,
          words: [agent.program.name, agent.space_name],
          status: agent.status,
          since: agent.since,
          terminal: agent.address,
          lights: [agent.address],
        }),
      ),
    ...panes
      .filter(
        (pane) =>
          pane.terminal !== null &&
          !taskTerminals.has(pane.terminal) &&
          !agentTerminals.has(pane.terminal),
      )
      .map((pane) =>
        make({
          kind: "terminal",
          id: `terminal:${pane.terminal}`,
          name: pane.name ?? pane.title,
          project: projects.get(pane.terminal) ?? null,
          words: [pane.program.name, pane.cwd],
          terminal: pane.terminal,
          lights: [pane.terminal],
        }),
      ),
    ...spaces.map((space) => {
      const tabs = new Set(space.tabs.map((tab) => tab.id));
      const lights = panes
        .filter((pane) => pane.terminal !== null && tabs.has(pane.tab))
        .map((pane) => pane.terminal);
      const changed = space.tabs.map((tab) => tab.changed_at).filter((at) => at !== null);
      return make({
        kind: "space",
        id: `space:${space.id}`,
        name: space.name,
        project: projects.get(lights[0]) ?? null,
        words: [space.branch, space.folder],
        status: space.status,
        since: changed.length === 0 ? null : Math.max(...changed),
        space: space.id,
        lights,
      });
    }),
  ];
};

// The ids the hits light: every task key and terminal their items name.
export const litOf = (hits) => new Set(hits.flatMap((hit) => hit.item.lights));

// The herdr agents by what they need, merged with foreman's tokens without
// counting one twice. `need` is `needsYouOf`'s: foreman's alerts, then blocked
// agents no token shows, longest waiting first; a token's blocked agent is
// covered by its alerts. `working` and `idle` (idle and done) hold every other
// agent. An entry has `id`, `key` (the task, when the agent is a task's),
// `terminal`, `project`, `since` and `lights`.
export const triageOf = (alerts, agents, tokens, projects) => {
  const byTerminal = new Map(tokens.filter((t) => t.terminal !== null).map((t) => [t.terminal, t]));
  const byKey = new Map(tokens.map((token) => [token.key, token]));
  const entry = (fields) => ({
    ...fields,
    lights: [fields.key, fields.terminal].filter((id) => id !== null),
  });
  const ofAgent = (agent) =>
    entry({
      id: `terminal:${agent.address}`,
      key: byTerminal.get(agent.address)?.key ?? null,
      terminal: agent.address,
      title: agent.title,
      status: agent.status,
      project: projects.get(agent.address) ?? agent.space_name,
      since: agent.since,
    });
  const needs = needsYouOf(alerts, agents, [...byTerminal.keys()]);
  const addressed = new Map(agents.map((agent) => [agent.address, agent]));
  const need = [
    ...needs.alerts.map((alert, index) =>
      entry({
        id: `alert:${index}`,
        key: alert.key ?? null,
        terminal: byKey.get(alert.key)?.terminal ?? null,
        project: alert.project ?? null,
        since: null,
      }),
    ),
    ...needs.agents.map((one) => ofAgent(addressed.get(one.terminal))),
  ];
  const others = agents.filter(
    (agent) => agent.status !== "blocked" || !byTerminal.has(agent.address),
  );
  return {
    need,
    working: others.filter((agent) => agent.status === "working").map(ofAgent),
    idle: others.filter((agent) => agent.status === "idle" || agent.status === "done").map(ofAgent),
  };
};

// The entry after `current` (an id, key or terminal) among those with
// something to show, wrapping; the first when `current` is none of them; null
// when none can be shown.
export const nextEntry = (entries, current) => {
  const showable = entries.filter((entry) => entry.key !== null || entry.terminal !== null);
  if (showable.length === 0) return null;
  const at =
    current === null
      ? -1
      : showable.findIndex(
          (entry) => entry.id === current || entry.key === current || entry.terminal === current,
        );
  return showable[(at + 1) % showable.length];
};
