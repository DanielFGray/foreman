/**
 * The colour roles foreman's panels wear, for the program that draws them to
 * paint: `muted`, `ok`, `warning`, `danger`, `accent`, and the `status_*` roles
 * of a running thing. Foreman's own states are named here in those terms.
 */

/** The role of a task's state on the floor. */
export const taskRole = (state: string): string => TASK_ROLES[state] ?? "muted";

const TASK_ROLES: Readonly<Record<string, string>> = {
  blocked: "status_blocked",
  running: "status_working",
  waiting: "warning",
  landed: "ok",
  gone: "danger",
};
