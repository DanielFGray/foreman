import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Whether the project that holds `directory` is a bun project: the nearest
 * directory upward with a package manager's lockfile has bun's. A project
 * with no lockfile is not known to be bun's, so it is not.
 */
export const bunProject = (directory: string): boolean => {
  for (let at = directory; ; at = dirname(at)) {
    if (BUN_LOCKFILES.some((file) => existsSync(join(at, file)))) return true;
    if (OTHER_LOCKFILES.some((file) => existsSync(join(at, file)))) return false;
    if (dirname(at) === at) return false;
  }
};

const BUN_LOCKFILES = ["bun.lock", "bun.lockb"];
const OTHER_LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];
