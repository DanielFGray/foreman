import { execFileSync } from "node:child_process";
import type { Repo } from "./release.ts";

const NONE: Repo = { branch: undefined, remotes: {}, pushRemote: undefined };

/**
 * The repository that holds `directory`, read with git. A directory outside a
 * repository, or one that does not exist, has no branch and no remotes.
 */
export const repoOf = (directory: string): Repo => {
  const branch = git(directory, "symbolic-ref", "--quiet", "--short", "HEAD");
  const listing = git(directory, "remote", "-v");
  if (branch === undefined && listing === undefined) return NONE;
  const remotes: Record<string, string> = {};
  // `git remote -v` prints the URL a push uses (a `pushurl` and `insteadOf` applied).
  for (const line of (listing ?? "").split("\n")) {
    const found = /^(\S+)\t(\S+) \(push\)$/.exec(line);
    if (found !== null) remotes[found[1]!] = found[2]!;
  }
  const configured =
    (branch === undefined ? undefined : git(directory, "config", `branch.${branch}.pushRemote`)) ??
    git(directory, "config", "remote.pushDefault") ??
    (branch === undefined ? undefined : git(directory, "config", `branch.${branch}.remote`));
  const pushRemote = configured ?? ("origin" in remotes ? "origin" : undefined);
  return { branch, remotes, pushRemote };
};

/** One git command's trimmed output, or undefined when it fails or prints nothing. */
const git = (directory: string, ...args: ReadonlyArray<string>): string | undefined => {
  try {
    const out = execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
};
