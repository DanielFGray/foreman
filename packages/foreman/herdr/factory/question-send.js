// Answers a question by pressing keys in the agent's terminal. Both the floor
// and its menu popup (separate copies of the mod) call this.
import { hc } from "herdr";
import { keysFor, onScreen } from "./question.js";

// Picks option `index` of a single question. The keys go only while the
// terminal's screen shows the question; otherwise nothing is pressed.
// Resolves { ok, why }.
export const sendAnswer = async (terminal, pending, index) => {
  const screen = await hc(["read", terminal]);
  if (screen.code !== 0) return { ok: false, why: "could not read the terminal" };
  if (!onScreen(screen.stdout, pending))
    return { ok: false, why: "the terminal does not show this question" };
  const sent = await hc(["keys", terminal, ...keysFor(index)]);
  return sent.code === 0 ? { ok: true, why: "" } : { ok: false, why: sent.stderr.trim() };
};
