// What a Claude Code agent waits on, and how the floor answers it: by the keys
// a person would press in the agent's terminal, or a message. All pure;
// `question-send.js` reads hc and sends them.
//
// An `ask` is `{ kind, question, options, ... }`. `question` is the text the
// card shows, `options` the labels of its buttons, in screen order:
//   "question"   an AskUserQuestion; options are the question's answers.
//   "permission" a tool waits for approval; `tool`, `target`; options are the
//                dialog's numbered lines, read from the screen.
//   "stopped"    the turn ended on an API error; one option, "Continue", sent
//                as the message `continue`. `login` is true for a login error,
//                which has no options: only the person can fix it.
//
// It comes from the agent itself: Claude Code reports its state to the
// terminal (OSC 7501, the Program Status Protocol), and `hc get` keeps the
// report as `status`:
//   { kind: "question", msg: "answer: Q (A · B · C)", state: "blocked" }
//   { kind: "permission", msg: "approve Bash: touch y", state: "blocked" }
//   { kind: "auth", msg: "Please run /login · API Error: 401 ...", state: "blocked" }
//   { msg: "API Error: Connection refused ...", state: "error" }
// A question's report names only the question and its option labels, and a
// permission's only the tool and target: whether a question is one of several,
// or multi-select, and a permission's options, show only on the screen, so the
// screen decides whether a click can answer.
import { lastLines } from "./screen.js";

// Which agents the floor asks about: Claude Code, whose keys are known, while
// it waits on a person (blocked) or stopped on an error.
export const asksQuestions = (agent) =>
  (agent.status === "blocked" || agent.status === "error") && agent.app === "claude-code";

// The ask in an hc status, or null when the status asks nothing.
export const askOf = (status) => {
  if (typeof status?.msg !== "string") return null;
  const { msg } = status;
  if (status.kind === "question") {
    const text = msg.replace(/^answer:\s*/, "");
    const listed = /^(.*) \(([^()]*)\)$/.exec(text);
    return listed === null
      ? { kind: "question", question: text, options: [] }
      : {
          kind: "question",
          question: listed[1],
          options: listed[2].split(" · ").filter((label) => label !== ""),
        };
  }
  if (status.kind === "permission") {
    const listed = /^approve ([^:]+):\s*(.*)$/s.exec(msg);
    return listed === null
      ? null
      : {
          kind: "permission",
          question: `${listed[1]}: ${listed[2]}`,
          tool: listed[1],
          target: listed[2],
          options: [],
        };
  }
  if (status.kind === "auth" || status.state === "error") {
    const login = status.kind === "auth" || /\/login/.test(msg);
    return { kind: "stopped", question: msg, login, options: login ? [] : ["Continue"] };
  }
  return null;
};

// The option labels of a permission dialog on `screen`: the numbered lines
// under its last "Do you want ..." line, [] when none shows.
export const permissionOptions = (screen) => {
  const lines = lastLines(screen, 400, 400).split("\n");
  const at = lines.findLastIndex((line) => /Do you want/.test(line));
  if (at < 0) return [];
  const options = [];
  for (const line of lines.slice(at + 1)) {
    const numbered = /^\s*(?:❯\s*)?(\d+)\.\s+(.+?)\s*$/.exec(line);
    if (numbered !== null && Number(numbered[1]) === options.length + 1) options.push(numbered[2]);
    else if (options.length > 0 && line.trim() === "") break;
  }
  return options;
};

// The keys that pick option `index` (0 = first) of a numbered list: Claude
// Code's list starts on its first option, so down `index` times and Enter,
// which submits a single question or a permission at once.
export const keysFor = (index) => [...Array(index).fill("down"), "enter"];

// Whether a click can answer `ask` on this screen: "" when it can, else why
// not. The screen must show what the ask names, so a click on a stale card
// cannot press keys into whatever the agent shows now; a question must be a
// lone single-select one and a permission's cursor must stand on its first
// option, since those are the only keys known.
export const refusal = (screen, ask) => {
  const seen = lastLines(screen, 400, 400);
  const flat = plain(seen);
  const shown = (text) => flat.includes(plain(text).slice(0, 60));
  if (ask.kind === "stopped") {
    if (ask.login) return "it needs a login, done in the terminal";
    return shown(ask.question) ? "" : "the terminal does not show this error";
  }
  if (ask.options.length === 0)
    return `the ${ask.kind === "permission" ? "prompt" : "question"} lists no options`;
  if (ask.kind === "permission") {
    const onScreen = permissionOptions(screen);
    const same =
      onScreen.length === ask.options.length &&
      onScreen.every((label, index) => label === ask.options[index]);
    if (!same || ![ask.target, ask.target.split("/").pop()].some(shown))
      return "the terminal does not show this prompt";
    if (!/❯\s*1\./.test(seen)) return "its cursor is not on the first option";
    return "";
  }
  if (!shown(ask.question) || !ask.options.every((label) => flat.includes(plain(label))))
    return "the terminal does not show this question";
  if (/←\/→ to switch/.test(seen)) return "it is one of several questions";
  if (/\[[ x✔]\]|[☐☑]/.test(seen)) return "it takes several answers";
  return "";
};

// Whether a sent answer arrived: "pending" (too soon to tell), "delivered",
// "undelivered" (the agent still waits and the ask still shows: the card turns
// red with Retry), or "expired" (undelivered for DELIVERY_EXPIRY_MS: the card
// says so and gives up). `waiting` is whether the agent still stands in the
// same wait; `onScreen` whether the screen still shows the ask. An agent that
// still waits behind a screen that moved on counts as delivered: the floor
// asks it again.
export const DELIVERY_WAIT_MS = 5000;
export const DELIVERY_EXPIRY_MS = 10 * 60 * 1000;
export const deliveryOf = ({ sentAt, now, waiting, onScreen }) => {
  if (!waiting) return "delivered";
  const age = now - sentAt;
  if (age < DELIVERY_WAIT_MS) return "pending";
  if (!onScreen) return "delivered";
  return age >= DELIVERY_EXPIRY_MS ? "expired" : "undelivered";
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
// each waiting agent and drops agents that stopped waiting. `since` is when
// herdr says the agent began waiting, so a new wait asks again.
export const staleAsks = (known, agents) => {
  const blocked = new Map(agents.filter(asksQuestions).map((agent) => [agent.address, agent]));
  const drop = [...known.keys()].filter((terminal) => !blocked.has(terminal));
  // An agent with no ask yet is asked again each round: its status may come
  // before its dialog, and a permission's options come from the screen.
  const ask = [...blocked.values()]
    .filter((agent) => {
      const entry = known.get(agent.address);
      return (
        entry === undefined ||
        entry.since !== agent.since ||
        entry.ask === null ||
        (entry.ask.kind === "permission" && entry.ask.options.length === 0)
      );
    })
    .map((agent) => agent.address);
  return { drop, ask };
};

export const ASKS_KEY = "factory.asks";
export const ASKS_OWNER_KEY = "factory.asks.owner";
export const ASK_REFRESH_MS = 3000;
export const ASK_LEASE_MS = 9000;

export const canPollAsks = (lease, owner, now, ttl = ASK_LEASE_MS) =>
  lease == null || lease.id === owner || now - lease.at >= ttl;

const asksMap = (raw) =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? new Map(Object.entries(raw)) : new Map();

// One shared question source across mounted copies of the factory mod (floor
// and rail). One active poller holds a short lease in `ASKS_OWNER_KEY` and
// publishes results to `ASKS_KEY`; every density reads `askOf` from `ASKS_KEY`
// without duplicating `hc` screen reads.
export const createAskSource = ({
  owner,
  agents,
  shared,
  setShared,
  readAsk,
  stillShown,
  now = () => Date.now(),
  ttl = ASK_LEASE_MS,
}) => {
  let asking = false;
  let checking = false;

  const readMap = () => asksMap(shared(ASKS_KEY));
  const writeMap = (map) => setShared(ASKS_KEY, Object.fromEntries(map));

  const checkDeliveries = (later, redraw) => {
    if (checking) return;
    const at = now();
    const due = [...readMap()].filter(
      ([, entry]) => entry.sent !== undefined && at - entry.sent.at >= DELIVERY_WAIT_MS,
    );
    if (due.length === 0) return;
    checking = true;
    later(async () => {
      try {
        for (const [terminal, entry] of due) {
          const agent = agents().find((one) => one.address === terminal);
          const waiting = agent !== undefined && asksQuestions(agent) && agent.since === entry.since;
          const onScreen = waiting && (await stillShown(terminal, entry.ask).catch(() => false));
          const verdict = deliveryOf({ sentAt: entry.sent.at, now: at, waiting, onScreen });
          const current = readMap();
          const live = current.get(terminal);
          if (live?.sent?.at !== entry.sent.at || live?.since !== entry.since) continue;
          if (verdict === "undelivered") current.set(terminal, { ...live, delivery: verdict });
          else if (verdict === "expired")
            current.set(terminal, { since: live.since, ask: live.ask, lost: live.sent.label });
          else if (verdict === "delivered") current.delete(terminal);
          writeMap(current);
        }
      } finally {
        checking = false;
      }
      redraw();
    });
  };

  return {
    askOf(terminal) {
      if (terminal == null) return undefined;
      const entry = readMap().get(terminal);
      return entry?.ask == null ? undefined : entry;
    },
    recordSent(terminal, entry, sent) {
      const current = readMap();
      current.set(terminal, { since: entry.since, ask: entry.ask, sent });
      writeMap(current);
    },
    poll(later, redraw) {
      const at = now();
      if (!canPollAsks(shared(ASKS_OWNER_KEY), owner, at, ttl)) return false;
      setShared(ASKS_OWNER_KEY, { id: owner, at });
      const current = readMap();
      const { drop, ask } = staleAsks(current, agents());
      if (drop.length > 0) {
        for (const terminal of drop) current.delete(terminal);
        writeMap(current);
      }
      checkDeliveries(later, redraw);
      if (ask.length === 0 || asking) return true;
      asking = true;
      later(async () => {
        try {
          for (const terminal of ask) {
            const since = agents().find((agent) => agent.address === terminal)?.since ?? null;
            const parsed = await readAsk(terminal).catch(() => null);
            const next = readMap();
            next.set(terminal, { since, ask: parsed });
            writeMap(next);
          }
        } finally {
          asking = false;
        }
        redraw();
      });
      return true;
    },
    release() {
      if (shared(ASKS_OWNER_KEY)?.id === owner) setShared(ASKS_OWNER_KEY, null);
    },
  };
};
