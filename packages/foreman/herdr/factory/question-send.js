// Reads the question an agent waits on, and answers it by pressing keys in its
// terminal. Both the floor and its menu popup (separate copies of the mod)
// call these.
import { hc } from "herdr";
import { askOf, keysFor, refusal } from "./question.js";

// The question the agent in `terminal` waits on (`askOf`), or null.
export const readAsk = async (terminal) => {
  const got = await hc(["get", terminal, "--json"]);
  if (got.code !== 0) return null;
  try {
    return askOf(JSON.parse(got.stdout).status);
  } catch {
    return null;
  }
};

// Picks option `index` of `ask`. The keys go only while the terminal's screen
// shows that question as one the keys can answer (`refusal`); otherwise
// nothing is pressed. Resolves { ok, why }.
export const sendAnswer = async (terminal, ask, index) => {
  const screen = await hc(["read", terminal]);
  if (screen.code !== 0) return { ok: false, why: "could not read the terminal" };
  const why = refusal(screen.stdout, ask);
  if (why !== "") return { ok: false, why };
  const sent = await hc(["keys", terminal, ...keysFor(index)]);
  return sent.code === 0 ? { ok: true, why: "" } : { ok: false, why: sent.stderr.trim() };
};
