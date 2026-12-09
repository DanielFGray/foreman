// The question a Claude Code agent waits on (`AgentQuestion` in foreman's UI
// contract), and how the floor answers it: by the keys a person would press in
// the agent's terminal. All pure; `question-send.js` sends them.
import { lastLines } from "./screen.js";

// Which agents the floor asks about: Claude Code's AskUserQuestion only.
export const asksQuestions = (agent) => agent.status === "blocked" && agent.app === "claude-code";

// A question the floor can answer with one click: one question, one choice.
// Several questions and multi-select take more keys than are known to work,
// so their card sends the operator to the terminal.
export const answerable = (pending) =>
  pending.questions.length === 1 &&
  !pending.questions[0].multiSelect &&
  pending.questions[0].options.length > 0;

// The keys that pick option `index` (0 = first) of a single-select question:
// Claude Code's list starts on its first option, so down `index` times and Enter.
export const keysFor = (index) => [...Array(index).fill("down"), "enter"];

// Lower-case text with markup and layout dropped, so a wrapped line or a
// markdown mark in the screen does not hide a label that is there.
const plain = (text) =>
  text
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// Whether the terminal's screen shows this question: its text and every
// option label. Keys go to the terminal only while it does, so a click on a
// stale card cannot press keys into whatever the agent shows now.
export const onScreen = (screen, pending) => {
  const seen = plain(lastLines(screen, 400, 400));
  const one = pending.questions[0];
  return (
    seen.includes(plain(one.question).slice(0, 60)) &&
    one.options.every((option) => seen.includes(plain(option.label)))
  );
};

// The card's cache of asks: terminal -> { since, pending }. Keeps what the
// server said for each blocked agent and drops agents that stopped waiting.
// `since` is when herdr says the agent became blocked, so a new wait asks again.
export const staleAsks = (known, agents) => {
  const blocked = new Map(agents.filter(asksQuestions).map((agent) => [agent.address, agent]));
  const drop = [...known.keys()].filter((terminal) => !blocked.has(terminal));
  // A blocked agent with no question yet is asked again each round: the
  // transcript may not hold it yet.
  const ask = [...blocked.values()]
    .filter((agent) => {
      const entry = known.get(agent.address);
      return entry === undefined || entry.since !== agent.since || entry.pending === null;
    })
    .map((agent) => agent.address);
  return { drop, ask };
};
