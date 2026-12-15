import type { Policy } from "./policy.ts";

/**
 * The projects foreman works in, registered by the operator in the policy file.
 *
 * A project is a git checkout the operator registered: `projects.<name>.checkout`
 * in the policy file (`foreman project add`). Its name is the tasks project its
 * tasks live in, by default the checkout's folder name. Registered projects
 * take work whether or not a herdr-app space is open in them; spaces never
 * change the set.
 *
 * A project the operator is draining (`removing`) takes no new work. It stays
 * in the set, so settling, review, landing and the sweep finish what is under
 * way, and the dispatcher drops its registration once nothing is left. A
 * checkout that is not on disk holds its project, with the path as the reason.
 * A foreman worker in a checkout that no registered project names belongs to
 * no project: the dispatcher neither settles nor stops it.
 */
export interface Project {
  readonly name: string;
  readonly directory: string;

  /** The project's own check, `scripts/verify`, when it keeps one. */
  readonly verify: string | undefined;

  /** The project's own dev server, `scripts/preview`, when it keeps one. It runs in a task's worktree. */
  readonly preview: string | undefined;

  /** The git remote each merged target is pushed to, by name, when the project names one. */
  readonly forge?: string | undefined;

  /** The project drains: it takes no new work, and its registration drops when nothing is left. */
  readonly removing: boolean;
}

/** The registered projects of a policy, by name. */
export const projectSet = (
  policy: Pick<Policy, "projects">,
): ReadonlyArray<Omit<Project, "verify" | "preview">> =>
  Object.entries(policy.projects)
    .flatMap(([name, entry]) =>
      entry.checkout === undefined
        ? []
        : [
            {
              name,
              directory: entry.checkout,
              removing: entry.removing === true,
              forge: entry.forge,
            },
          ],
    )
    .sort((first, second) => first.name.localeCompare(second.name));

/** The last folder of a path: a checkout's default project name. */
export const folderName = (directory: string) =>
  directory.replace(/\/+$/, "").split("/").pop() ?? directory;

/**
 * The project a git common directory belongs to. Every checkout and linked
 * worktree of one repository shares that directory, so `/build/foo/.git` is
 * project `foo`, and a space inside a task's worktree names its checkout's
 * project. Same rule as `Repository.checkoutOf`, which gives the checkout folder.
 * Plain string work, not `node:path`: the status page's browser bundle imports
 * this module through `project-view.ts`.
 */
export const projectOf = (commonDir: string) =>
  folderName(commonDir.replace(/\/+$/, "").replace(/\/[^/]*$/, ""));
