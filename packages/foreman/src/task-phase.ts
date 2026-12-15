import { Schema } from "effect";
import type { WorkerState } from "./fleet.ts";
import type { TaskStatus } from "./records.ts";

/** The observable situation that determines how settle must treat a task. */
export interface TaskPhaseInput {
  readonly status: TaskStatus;
  readonly reviewer: string | undefined;
  readonly worker: WorkerState;
  /**
   * The worker is an onboarding salvage in the operator's checkout, whose
   * tree is the operator's and is never committed or swept by foreman.
   */
  readonly attached: boolean;
  readonly committed: boolean;
  readonly holdsWork: boolean;
  readonly handoffExpired: boolean;
  /**
   * Placement puts the task past the author's running turn: at review, land,
   * done, or an author that named its exit.
   */
  readonly underReview: boolean;
  /**
   * The agent has made no progress past the stall grace without naming an
   * exit: it sat idle, or its screen stopped changing. Before that it may still
   * be steered by hand, so settle leaves it alone.
   */
  readonly stalled: boolean;
}

/** One settled task's next handling, derived from the current world. */
export const TaskPhase = Schema.Literals([
  "Landed",
  "Canceled",
  "ReviewReturned",
  "VanishedAttached",
  /**
   * A reviewer's pane is gone with its review run still open. The task stays
   * claimed at review and attention asks the operator: a person may have
   * closed it to take over, and nothing tells that from a crash.
   */
  "ReviewVanished",
  "VanishedWithWork",
  "VanishedEmpty",
  "Blocked",
  "ReviewWaiting",
  "ReviewExpired",
  "ReviewStopped",
  "Residue",
  "AuthorStopped",
  "Idle",
]);
export type TaskPhase = typeof TaskPhase.Type;

/** Classifies one non-working owned task before settle performs its effects. */
export const phaseOf = (input: TaskPhaseInput): TaskPhase => {
  if (input.status === "done") return "Landed";
  if (input.status === "canceled") return "Canceled";

  if (input.reviewer !== undefined && input.status === "open") {
    return "ReviewReturned";
  }

  if (input.worker === "gone") {
    // Settling a vanish returns the task to the queue and keeps its worktree
    // for the next author, which still reads as a gone worker. Only a claimed
    // task has a vanish left to settle.
    if (input.status !== "in_progress") return "Idle";
    if (input.reviewer !== undefined) return "ReviewVanished";
    if (input.attached) return "VanishedAttached";
    return input.committed || input.holdsWork ? "VanishedWithWork" : "VanishedEmpty";
  }

  if (input.worker === "blocked") return "Blocked";

  if (input.underReview) {
    if (input.reviewer === undefined) {
      return input.handoffExpired ? "ReviewExpired" : "ReviewWaiting";
    }
    return input.stalled ? "ReviewStopped" : "Idle";
  }

  if (input.status !== "in_progress") return "Residue";
  return input.stalled ? "AuthorStopped" : "Idle";
};
