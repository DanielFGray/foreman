import type { AgentRole, Worker } from "../fleet.ts";
import { modeOf, type Policy } from "../policy.ts";

/** A question a live agent is waiting on, and the role that asked it. */
export interface OverdueQuestion {
  readonly role: AgentRole;
  /** The question as the harness reports it, without its `answer:` prefix. */
  readonly question: string;
}

/**
 * The questions a worker's agents wait on past `questionWaitMinutes`, or all of
 * them while draining. The wait runs from when the pane became blocked
 * (`since`), so a changed question does not restart it. Permission and auth
 * blocks are never parked.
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
