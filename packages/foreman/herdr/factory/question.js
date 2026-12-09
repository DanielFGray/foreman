// The question a Claude Code agent waits on, and how the floor answers it: by
// the keys a person would press in the agent's terminal. All pure;
// `question-send.js` reads hc and sends them.
//
// The question comes from the agent itself: Claude Code reports its state to
// the terminal (OSC 7501, the Program Status Protocol), and `hc get` keeps the
// report as `status`. A question reads `{ kind: "question", msg: "answer: Q
// (A · B · C)" }`. The report names only the question on screen and its option
// labels: whether it is one of several, or multi-select, shows only on the
// screen, so the screen decides whether a click can answer it.
import { lastLines } from "./screen.js";

// Which agents the floor asks about: Claude Code, whose keys are known.
export const asksQuestions = (agent) => agent.status === "blocked" && agent.app === "claude-code";

// The question in an hc status, `{ question, options }` with option labels,
// or null when the status is not a question.
export const askOf = (status) => {
  if (status?.kind !== "question" || typeof status.msg !== "string") return null;
  const text = status.msg.replace(/^answer:\s*/, "");
  const listed = /^(.*) \(([^()]*)\)$/.exec(text);
  return listed === null
    ? { question: text, options: [] }
    : { question: listed[1], options: listed[2].split(" · ").filter((label) => label !== "") };
};

// The keys that pick option `index` (0 = first) of a single-select question:
// Claude Code's list starts on its first option, so down `index` times and
// Enter, which submits a single question at once.
export const keysFor = (index) => [...Array(index).fill("down"), "enter"];

// Whether a click can answer `ask` on this screen: "" when it can, else why
// not. The screen must show the question and every option, so a click on a
// stale card cannot press keys into whatever the agent shows now; and it must
// be a lone single-select question, whose keys are the only ones known.
export const refusal = (screen, ask) => {
  const seen = lastLines(screen, 400, 400);
  const flat = plain(seen);
  if (ask.options.length === 0) return "the question lists no options";
  if (
    !flat.includes(plain(ask.question).slice(0, 60)) ||
    !ask.options.every((label) => flat.includes(plain(label)))
  )
    return "the terminal does not show this question";
  if (/←\/→ to switch/.test(seen)) return "it is one of several questions";
  if (/\[[ x✔]\]|[☐☑]/.test(seen)) return "it takes several answers";
  return "";
};

// Lower-case text with markup and layout dropped, so a wrapped line or a
// markdown mark in the screen does not hide a label that is there.
const plain = (text) =>
  text
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// The card's cache of asks: terminal -> { since, ask }. Keeps what hc said for
// each blocked agent and drops agents that stopped waiting. `since` is when
// herdr says the agent became blocked, so a new wait asks again.
export const staleAsks = (known, agents) => {
  const blocked = new Map(agents.filter(asksQuestions).map((agent) => [agent.address, agent]));
  const drop = [...known.keys()].filter((terminal) => !blocked.has(terminal));
  // A blocked agent with no question yet is asked again each round: it may be
  // waiting on a permission, and a question can follow.
  const ask = [...blocked.values()]
    .filter((agent) => {
      const entry = known.get(agent.address);
      return entry === undefined || entry.since !== agent.since || entry.ask === null;
    })
    .map((agent) => agent.address);
  return { drop, ask };
};
