import type { AgentRole, Worker } from "../fleet.ts";
import { modeOf, type Policy } from "../policy.ts";

/** A question a live agent is waiting on, and the role that asked it. */
export interface OverdueQuestion {
  readonly role: AgentRole;
  /** The question as the harness reports it, without its `answer:` prefix. */
  readonly question: string;
}

/**
 * The question a worker's agent is waiting on that foreman must park now, if
 * any: a Claude Code agent blocked on a question for at least
 * `questionWaitMinutes`, or any such agent while the fleet is draining.
 *
 * The wait is read from the pane's `since`, which the harness reports (it
 * survives a dispatcher restart). A permission or auth block is not a
 * question and is never parked here. Only a foreman-owned worker is parked: a
 * hand terminal has no run for the dispatcher to close.
 */
export const overdueQuestionOf = (
  worker: Pick<Worker, "owner" | "roles">,
  policy: Policy,
  now: number,
): OverdueQuestion | undefined => {
  if (worker.owner !== "foreman") return undefined;
  const draining = modeOf(policy) === "draining";
  const limit = policy.questionWaitMinutes * 60_000;
  for (const [role, pane] of worker.roles) {
    if (pane.state !== "blocked" || pane.report?.kind !== "question") continue;
    const waited = pane.since === undefined ? undefined : now - pane.since;
    if (draining || (waited !== undefined && waited >= limit)) {
      return { role, question: questionText(pane.report.message) };
    }
  }
  return undefined;
};

/** The question text, which the harness reports as `answer: <question> (<options>)`. */
const questionText = (message: string | undefined): string => {
  const text = message?.replace(/^answer:\s*/, "").trim() ?? "";
  return text === "" ? "The agent is waiting on a question." : text;
};
