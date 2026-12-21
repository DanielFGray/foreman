import type { AgentRole, Worker } from "../fleet.ts";
import { modeOf, type Policy } from "../policy.ts";

/** A question a live agent is waiting on, and the role that asked it. */
export interface OverdueQuestion {
  readonly role: AgentRole;
  /** The question as the harness reports it, without its `answer:` prefix. */
  readonly question: string;
}

/**
 * Every question a worker's agents are waiting on that foreman must park now:
 * an agent blocked on a question (the harness reports `kind: question`) for at
 * least `questionWaitMinutes`, or any such agent while the fleet is draining.
 *
 * The wait is the time since the pane became blocked (`since`, which the
 * harness reports and which survives a dispatcher restart). It does not restart
 * when the question changes while the pane stays blocked. A permission or auth
 * block is not a question and is never parked here. Only a foreman-owned
 * worker is parked: a hand terminal has no run for the dispatcher to close.
 */
export const overdueQuestionsOf = (
  worker: Pick<Worker, "owner" | "roles">,
  policy: Policy,
  now: number,
): ReadonlyArray<OverdueQuestion> => {
  if (worker.owner !== "foreman") return [];
  const draining = modeOf(policy) === "draining";
  const limit = policy.questionWaitMinutes * 60_000;
  return [...worker.roles].flatMap(([role, pane]) => {
    if (pane.state !== "blocked" || pane.report?.kind !== "question") return [];
    const waited = pane.since === undefined ? undefined : now - pane.since;
    if (!draining && (waited === undefined || waited < limit)) return [];
    return [{ role, question: questionText(pane.report.message) }];
  });
};

/** The question text, which the harness reports as `answer: <question> (<options>)`. */
const questionText = (message: string | undefined): string => {
  const text = message?.replace(/^answer:\s*/, "").trim() ?? "";
  return text === "" ? "The agent is waiting on a question." : text;
};
