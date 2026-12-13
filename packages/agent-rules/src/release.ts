/**
 * What counts as a release, and the question to put to the operator before one
 * runs. The operator's rule: a push of `main` or `master`, a push to a public
 * remote, a pull request, a release tag, and a package publish each need the
 * operator's approval. A push of any other branch to a private remote does not.
 *
 * Pure: what only git knows (remote URLs, the current branch) arrives as a
 * `Repo` that the harness adapter reads (`repoOf`).
 */
import { firstPositional, gitCall, type Words } from "./shell.ts";

/** What a push needs to know about the repository it runs in. */
export interface Repo {
  /** The checked-out branch, or undefined on a detached HEAD or outside a repository. */
  readonly branch: string | undefined;
  /** Each remote's push URL, by name. */
  readonly remotes: Readonly<Record<string, string>>;
  /** The remote a `git push` with no remote named pushes to, when the repository has one. */
  readonly pushRemote: string | undefined;
}

/** The repository that holds a directory (`Where.git`). */
export type RepoOf = (directory: string) => Repo;

/** The reason the operator reads when these words are a release, or undefined. */
export const releaseOf = (words: Words, directory: string, repoOf: RepoOf): string | undefined => {
  const git = gitCall(words, directory);
  if (git !== undefined)
    return git.verb === "push" ? pushRelease(git.args, repoOf(git.directory)) : undefined;
  return ghRelease(words) ?? publishRelease(words);
};

const PUBLIC_HOSTS = ["github.com", "gitlab.com", "codeberg.org", "bitbucket.org"];
const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);
/** `git push` options that take the next word as their value. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
]);
/** `git push` options that send more than one named ref. */
const WIDE_OPTIONS: Readonly<Record<string, string>> = {
  "--all": "every branch, main included",
  "--branches": "every branch, main included",
  "--mirror": "every ref",
  "--tags": "every tag",
  "--follow-tags": "annotated tags",
};

const pushRelease = (args: Words, repo: Repo): string | undefined => {
  const positional: Array<string> = [];
  let remote: string | undefined;
  let wide: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === "--") {
      positional.push(...args.slice(at + 1));
      break;
    }
    if (arg === "-n" || arg === "--dry-run") return undefined;
    if (arg === "--repo") remote = args[++at];
    else if (arg.startsWith("--repo=")) remote = arg.slice("--repo=".length);
    else if (VALUE_OPTIONS.has(arg)) at++;
    else if (arg.startsWith("-")) wide ??= WIDE_OPTIONS[arg];
    else positional.push(arg);
  }
  remote ??= positional.shift() ?? repo.pushRemote;
  const url = remote === undefined ? undefined : (repo.remotes[remote] ?? remote);
  const host = url === undefined ? undefined : hostOf(url);
  if (host !== undefined && isPublic(host))
    return `git push to a public remote (${host}) publishes the work`;
  if (wide !== undefined) return `git push of ${wide} publishes release refs`;
  // With no refspec, git pushes the current branch.
  const refs = positional.length === 0 && repo.branch !== undefined ? [repo.branch] : positional;
  for (const [at, ref] of refs.entries()) {
    if (ref === "tag") return "git push of a release tag";
    if (refs[at - 1] === "tag") continue;
    const target = destinationOf(ref, repo.branch);
    if (target.startsWith("refs/tags/"))
      return `git push of the release tag ${target.slice("refs/tags/".length)}`;
    if (target.includes("*")) return `git push of the refspec ${ref}, which can include main`;
    if (PROTECTED_BRANCHES.has(target)) return `git push of ${target} releases it`;
  }
  return undefined;
};

/** The ref a push refspec writes: `src:dst` writes dst, a bare name writes itself. */
const destinationOf = (refspec: string, branch: string | undefined): string => {
  const spec = refspec.replace(/^\+/, "");
  const colon = spec.indexOf(":");
  const target = colon === -1 ? spec : spec.slice(colon + 1);
  const name = target === "HEAD" ? (branch ?? target) : target;
  return name.replace(/^refs\/heads\//, "");
};

/** The host of a git URL (`https://`, `ssh://`, scp-style `git@host:path`), or undefined for a path. */
const hostOf = (url: string): string | undefined =>
  (/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(url) ??
    /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)/.exec(url))?.[1]?.toLowerCase();

const isPublic = (host: string): boolean =>
  PUBLIC_HOSTS.some((public_) => host === public_ || host.endsWith(`.${public_}`));

/** `gh pr create` opens a pull request; `gh release create` cuts a release. */
const ghRelease = (words: Words): string | undefined => {
  if (words[0] !== "gh") return undefined;
  const [group, verb] = withoutRepoOption(words.slice(1)).filter((word) => !word.startsWith("-"));
  if (verb !== "create") return undefined;
  if (group === "pr") return "gh pr create opens a pull request";
  if (group === "release") return "gh release create cuts a release";
  return undefined;
};

const withoutRepoOption = (args: Words): Words => {
  const at = args.findIndex((arg) => arg === "-R" || arg === "--repo");
  return at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
};

const PUBLISHERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun", "cargo"]);

/** `npm publish` and its kin put a package on a public registry. */
const publishRelease = (words: Words): string | undefined => {
  const [program] = words;
  if (program === undefined || !PUBLISHERS.has(program)) return undefined;
  if (words.includes("--dry-run")) return undefined;
  const args = words.slice(1);
  // `yarn npm publish` is yarn berry's spelling.
  const verb = program === "yarn" && args[0] === "npm" ? args[1] : firstPositional(args);
  return verb === "publish" ? `${program} publish puts a package on a public registry` : undefined;
};
