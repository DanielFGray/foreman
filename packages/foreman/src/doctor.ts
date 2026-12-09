import { Schema as S } from "effect";
import type { Mode } from "./policy.ts";

/**
 * `foreman doctor`: what stops the first dispatch.
 *
 * The checks are a pure function of one reading, so each failing case is
 * testable with plain data. `doctor-command.ts` gathers the reading through
 * the services and prints the lines.
 */

/** Something that could not be read, with why: a check on it fails with this text. */
export interface Unread {
  readonly unread: string;
}

export const isUnread = <A>(value: A | Unread): value is Unread =>
  typeof value === "object" && value !== null && "unread" in value;

/** What the first dispatch depends on, as one reading found it. */
export interface DoctorReading {
  /** The config file: its path, whether it exists, and the parse error when it does and fails. */
  readonly config: { readonly file: string; readonly present: boolean; readonly error?: string };
  /** Whether hc answers, or why it could not be asked. */
  readonly hc: true | Unread;
  /** The ladder's rungs, or why the registry could not be read. */
  readonly rungs: ReadonlyArray<{ readonly enabled: boolean; readonly author: boolean }> | Unread;
  /** The reviewers' count, or why the registry could not be read. */
  readonly reviewers: number | Unread;
  /**
   * The registered projects, each with its checkout, whether that is on disk
   * and whether a pipeline is drawn for it; or why they are unknown.
   */
  readonly projects:
    | ReadonlyArray<{
        readonly name: string;
        readonly directory: string;
        readonly present: boolean;
        readonly drawn: boolean;
      }>
    | Unread;
  /** The policy's mode, with the decode error when its file does not parse. */
  readonly policy: { readonly mode: Mode; readonly error?: string };
}

/**
 * One precondition. `act` names what a front end can do for it without the
 * command: `resume` the paused fleet.
 * `project` is set on a check about one project, and absent on a fleet-level one.
 */
export const Check = S.Struct({
  name: S.String,
  ok: S.Boolean,
  /** What was found: the state when ok, the problem when not. */
  detail: S.String,
  /** The one command that fixes a failing check. */
  fix: S.optional(S.String),
  project: S.optional(S.String),
  act: S.optional(S.Literal("resume")),
});
export type Check = typeof Check.Type;

const pass = (name: string, detail: string): Check => ({ name, ok: true, detail });
const fail = (name: string, detail: string, fix: string, rest: Partial<Check> = {}): Check => ({
  name,
  ok: false,
  detail,
  fix,
  ...rest,
});

/** Every precondition for the first dispatch, in the order to fix them. */
export const doctorChecks = (reading: DoctorReading): ReadonlyArray<Check> => [
  configCheck(reading.config),
  hcCheck(reading.hc),
  authorCheck(reading.rungs),
  reviewerCheck(reading.reviewers),
  ...projectChecks(reading.projects),
  policyCheck(reading.policy),
];

export const doctorPasses = (checks: ReadonlyArray<Check>): boolean =>
  checks.every((check) => check.ok);

/** The lines `foreman doctor` prints, a fix on its own line under a failing check. */
export const doctorLines = (checks: ReadonlyArray<Check>): ReadonlyArray<string> =>
  checks.flatMap((check) => [
    `${check.ok ? "ok  " : "FAIL"}  ${check.name.padEnd(20)} ${check.detail}`,
    ...(check.fix === undefined ? [] : [`      fix: ${check.fix}`]),
  ]);

const REGISTRY_FIX = "check TASKS_DB points at the task store";

const configCheck = (config: DoctorReading["config"]): Check =>
  config.error !== undefined
    ? fail("config", config.error, `edit ${config.file}, or delete it to use the defaults`)
    : pass("config", config.present ? config.file : `${config.file} is absent: defaults apply`);

const hcCheck = (hc: DoctorReading["hc"]): Check =>
  isUnread(hc)
    ? fail("hc", `hc cannot be reached: ${hc.unread}`, "start herdr-app, then check `hc` runs")
    : pass("hc", "reachable");

const authorCheck = (rungs: DoctorReading["rungs"]): Check => {
  const name = "author rung";
  if (isUnread(rungs))
    return fail(name, `the registry cannot be read: ${rungs.unread}`, REGISTRY_FIX);
  const count = rungs.filter((rung) => rung.enabled && rung.author).length;
  if (count > 0) return pass(name, `${count} enabled`);
  return rungs.length === 0
    ? fail(
        name,
        "the ladder has no rungs",
        "foreman models add <model> --harness <harness> --provider <provider>, then foreman ladder add <rung> <model>",
      )
    : fail(name, "no rung is enabled and set to author", "foreman ladder enable <rung>");
};

const reviewerCheck = (reviewers: DoctorReading["reviewers"]): Check => {
  const name = "reviewer";
  if (isUnread(reviewers))
    return fail(name, `the registry cannot be read: ${reviewers.unread}`, REGISTRY_FIX);
  return reviewers > 0
    ? pass(name, `${reviewers} registered`)
    : fail(name, "there are no reviewers", "foreman reviewers add <model>");
};

const projectChecks = (projects: DoctorReading["projects"]): ReadonlyArray<Check> => {
  const name = "project";
  if (isUnread(projects)) return [fail(name, projects.unread, "repair the file it names")];
  if (projects.length === 0)
    return [fail(name, "no project is registered", "foreman project add <checkout>")];
  return [
    pass(name, projects.map((project) => project.name).join(", ")),
    ...projects.flatMap((project) =>
      project.present
        ? []
        : [
            fail(
              `checkout ${project.name}`,
              `${project.directory} is not on disk: the project is held`,
              `foreman project remove ${project.name}, or foreman project add <checkout> --name ${project.name}`,
              { project: project.name },
            ),
          ],
    ),
    ...projects.map((project) =>
      project.drawn
        ? pass(`pipeline ${project.name}`, "drawn")
        : fail(
            `pipeline ${project.name}`,
            "none drawn: the project runs the empty pipeline and takes no task",
            `foreman pipeline edit ${project.name} '{"_tag":"StartFrom","standard":"worktree"}' && foreman pipeline save ${project.name}`,
            { project: project.name },
          ),
    ),
  ];
};

const policyCheck = (policy: DoctorReading["policy"]): Check => {
  const name = "policy";
  if (policy.error !== undefined)
    return fail(name, policy.error, "repair the policy file; `foreman policy show` reads it");
  if (policy.mode === "running") return pass(name, "running");
  return policy.mode === "paused"
    ? fail(name, "the fleet is paused", "foreman policy resume", { act: "resume" })
    : fail(name, "idle: no step is on, so nothing is dispatched", "foreman policy set author on");
};
