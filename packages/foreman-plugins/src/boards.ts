/**
 * Foreman's own boards as services. Their plugins are apart from these keys
 * (`plugins/foreman-tracker`, `plugins/foreman-ladder`), so a panel that uses a
 * board does not carry foreman's task store into its own module.
 */
import type { LadderBoard } from "foreman/ladder-board";
import type { TaskBoard } from "foreman/task-board";
import { service } from "trellis";

/** The task board: what a project's tracker supports, its tasks, the writes, and dispatch. */
export const Tracker = service<TaskBoard["Service"]>("foreman/Tracker");

/** The ladder board: the ladder and reviewers to read, and the verbs that edit them. */
export const LadderEditor = service<LadderBoard["Service"]>("foreman/LadderEditor");
