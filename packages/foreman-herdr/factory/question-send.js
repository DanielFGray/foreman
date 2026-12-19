// Reads what an agent waits on (`ask`, `question.js`), and answers it by
// pressing keys in its terminal, or by sending `continue` to a stopped one.
// Both the floor and its menu popup (separate copies of the mod) call these.
import { agents, hc, setShared, shared } from "herdr";
import { askOf, createAskSource, keysFor, permissionOptions, refusal } from "./question.js";

// The ask of the agent in `terminal` (`askOf`), or null. A permission's
// options are read from the screen, which the status does not carry.
export const readAsk = async (terminal) => {
  const got = await hc(["get", terminal, "--json"]);
  if (got.code !== 0) return null;
  try {
    const ask = askOf(JSON.parse(got.stdout).status);
    if (ask?.kind !== "permission") return ask;
    const screen = await hc(["read", terminal]);
    return screen.code === 0 ? { ...ask, options: permissionOptions(screen.stdout) } : ask;
  } catch {
    return null;
  }
};

// Whether the terminal's screen still shows `ask` as something a click can
// answer (`refusal`): the delivery check's "the answer is still on screen".
export const stillShown = async (terminal, ask) => {
  const screen = await hc(["read", terminal]);
  return screen.code === 0 && refusal(screen.stdout, ask) === "";
};

// Picks option `index` of `ask`. Nothing is sent unless the terminal's screen
// shows the ask as one the keys can answer (`refusal`). A stopped agent gets
// the message `continue`; the rest get keys. Resolves { ok, why }.
export const sendAnswer = async (terminal, ask, index) => {
  const screen = await hc(["read", terminal]);
  if (screen.code !== 0) return { ok: false, why: "could not read the terminal" };
  const why = refusal(screen.stdout, ask);
  if (why !== "") return { ok: false, why };
  const sent =
    ask.kind === "stopped"
      ? await hc(["send", terminal, "continue"])
      : await hc(["keys", terminal, ...keysFor(index)]);
  return sent.code === 0 ? { ok: true, why: "" } : { ok: false, why: sent.stderr.trim() };
};

let nextOwner = 0;

export const sharedAsks = (part) =>
  createAskSource({
    owner: `${part}-${++nextOwner}-${Math.random().toString(36).slice(2, 6)}`,
    agents,
    shared,
    setShared,
    readAsk,
    stillShown,
  });
