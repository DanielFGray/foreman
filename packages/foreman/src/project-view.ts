import { Schema as S } from "effect";
import { type Policy, TRACKERS, trackerOf } from "./policy.ts";
import { projectSet } from "./projects.ts";

/**
 * What `foreman project` and the UI contract say about the registry: pure
 * Schemas and reads, so a browser bundle takes them without Bun's file system.
 */

/** One registered project, as the operator keeps it in the policy file. */
export const ProjectRegistration = S.Struct({
  name: S.String,
  checkout: S.String,
  tracker: S.Literals(TRACKERS),
  /** The project drains: no new work, and the registration drops once nothing is left. */
  removing: S.Boolean,
});
export type ProjectRegistration = typeof ProjectRegistration.Type;

/**
 * What a removal did: `Removed` dropped the registration (after ending the
 * agents named in `stopped`, when asked to); `Draining` marked the project so
 * the dispatcher drops it when nothing is left.
 */
export const ProjectRemoval = S.Struct({
  outcome: S.Literals(["Removed", "Draining"]),
  name: S.String,
  stopped: S.Array(S.String),
});
export type ProjectRemoval = typeof ProjectRemoval.Type;

/** How `foreman project remove` treats a project with work under way. */
export const REMOVE_MODES = ["refuse", "stop", "drain"] as const;
export type RemoveMode = (typeof REMOVE_MODES)[number];

/** The registered projects of a policy, by name. */
export const registrationsOf = (policy: Policy): ReadonlyArray<ProjectRegistration> =>
  projectSet(policy).map(({ name, directory, removing }) => ({
    name,
    checkout: directory,
    tracker: trackerOf(policy, name),
    removing,
  }));
