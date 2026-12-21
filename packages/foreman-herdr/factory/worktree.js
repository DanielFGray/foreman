// Pure rules for worktree actions and the worktree dialog (`worktree-view.js`).
// Adapted from herdr-app's bundled `worktree` mod (Apache-2.0; see NOTICE).
// Paths agree with foreman's shared worktrees folder (`packages/foreman/src/paths.ts`):
// `<root>/<repo>/<branch-slug>`, defaulting `<root>` to `~/.herdr/worktrees`.

export const DEFAULT_WORKTREES_DIR = "~/.herdr/worktrees";

// Where a space is now: its first terminal's live folder, else where it was made.
export const spaceFolder = (space, allPanes = []) => {
  if (!space) return null;
  const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
  return allPanes.find((pane) => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder || null;
};

// Resolve `worktrees.directory` from herdr-app's `settings.json` text (or default).
// Paths belong to the space's machine, not necessarily the local app host.
export const resolveWorktreeRoot = (rawSettings, userHome) => {
  const parsed = rawSettings === null || rawSettings === undefined ? {} : JSON.parse(rawSettings);
  const directory = parsed?.worktrees?.directory ?? DEFAULT_WORKTREES_DIR;
  if (typeof directory !== "string" || !directory.trim()) {
    throw new Error("worktrees.directory must be a non-empty path.");
  }
  let path = directory.replace(/\\/g, "/");
  if (path === "~" || path.startsWith("~/")) {
    path = userHome.replace(/\\/g, "/").replace(/\/$/, "") + path.slice(1);
  }
  if (!path.startsWith("/") && !/^[A-Za-z]:\//.test(path)) {
    throw new Error("worktrees.directory must be an absolute path or start with ~/.");
  }
  return path.replace(/\/+$/, "");
};

// Home as `~` (git says C:/Users/x where Windows says C:\Users\x).
export const tildePath = (path, userHome) => {
  if (!path) return "";
  if (!userHome) return path;
  const p = path.replace(/\\/g, "/");
  const h = userHome.replace(/\\/g, "/").replace(/\/$/, "");
  if (p === h) return "~";
  return p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : path;
};

// Slug of a branch name for the checkout folder. Matches foreman's `branchSlug`
// for ASCII branches (e.g. `foreman/ts-1a2b3c` -> `foreman-ts-1a2b3c`) and falls
// back to a deterministic hash for symbol-only branch names.
export const branchSlug = (branch) => {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (name) return name;
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
};

// Full path for a new worktree checkout under `root`.
export const worktreePath = (root, repoName, branch) =>
  `${root.replace(/\/+$/, "")}/${repoName}/${branchSlug(branch)}`;

// Derive repo identity from `git rev-parse --show-toplevel` and
// `git rev-parse --path-format=absolute --git-common-dir`.
export const repoFromRevParse = (topOut, commonOut) => {
  const top = topOut.trim();
  const common = commonOut.trim();
  const main = common.endsWith("/.git") ? common.slice(0, -5) : common;
  // A bare repo hidden beside its worktrees (<project>/.bare) is named after its project.
  const parts = main.split("/");
  const name = parts.at(-1) === ".bare" ? parts.at(-2) : parts.at(-1);
  const linked = main !== top;
  return { top, main, name, linked, kind: linked ? "linked" : "main" };
};

// Every non-bare, non-prunable checkout from `git worktree list --porcelain`
// combined with `git for-each-ref` commit timestamps. Main checkout first,
// then most recently committed.
export const parseWorktrees = (porcelain, refsOut = "") => {
  const when = new Map(
    refsOut
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"))
      .map(([branch, at]) => [branch, Number(at) || 0]),
  );
  const out = [];
  for (const block of porcelain.trim().split(/\n\n+/)) {
    if (!block) continue;
    const lines = block.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((line) => line === "bare" || line.startsWith("prunable"))) continue;
    const branch =
      lines
        .find((line) => line.startsWith("branch "))
        ?.slice(7)
        .replace(/^refs\/heads\//, "") ?? null;
    const lockLine = lines.find((line) => line === "locked" || line.startsWith("locked "));
    const locked = lockLine === undefined ? null : lockLine === "locked" ? "" : lockLine.slice(7);
    out.push({
      path,
      branch,
      main: out.length === 0,
      at: branch ? (when.get(branch) ?? 0) : 0,
      locked,
    });
  }
  return out.sort((a, b) => Number(b.main) - Number(a.main) || b.at - a.at);
};

// Lock state of `targetPath` in `git worktree list --porcelain` output:
// null when unlocked, "" when locked with no reason, or the reason text.
export const worktreeLock = (porcelain, targetPath) => {
  const record = porcelain
    .trim()
    .split(/\n\n+/)
    .map((block) => block.split("\n"))
    .find(([first]) => first === `worktree ${targetPath}`);
  const lock = record?.find((field) => field === "locked" || field.startsWith("locked "));
  if (lock === undefined) return null;
  return lock === "locked" ? "" : lock.slice(7);
};

// The space showing a checkout: its first terminal is in it (deepest checkout wins).
export const spaceOfCheckout = (path, allCheckouts, machine, spaceList, paneList) => {
  const inside = (p, dir) => p === dir || p.startsWith(`${dir}/`);
  return spaceList.find((space) => {
    if ((space.machine ?? null) !== (machine ?? null)) return false;
    const at = spaceFolder(space, paneList)?.replace(/\\/g, "/");
    if (!at || !inside(at, path)) return false;
    return !allCheckouts.some(
      (other) => other.path !== path && other.path.length > path.length && inside(at, other.path),
    );
  });
};

// Filter worktree checkouts by branch or path (case-insensitive).
export const filterCheckouts = (list, query) => {
  const needle = (query ?? "").trim().toLowerCase();
  return (list ?? []).filter(
    (item) => !needle || `${item.branch ?? ""} ${item.path}`.toLowerCase().includes(needle),
  );
};

// Compact relative age from a unix timestamp in seconds.
export const formatAgo = (unixSeconds, nowMs = Date.now()) => {
  const delta = nowMs / 1000 - unixSeconds;
  if (delta < 3600) return `${Math.max(1, Math.round(delta / 60))}m`;
  if (delta < 86400) return `${Math.round(delta / 3600)}h`;
  if (delta < 86400 * 60) return `${Math.round(delta / 86400)}d`;
  return `${Math.round(delta / 86400 / 30)}mo`;
};

export const worktreeAddArgs = (path, branch, branchExists) =>
  branchExists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, "HEAD"];

export const worktreeRemoveArgs = (path, { dirty = false, hasSubmodules = false } = {}) => [
  "worktree",
  "remove",
  ...(dirty || hasSubmodules ? ["--force"] : []),
  path,
];

// Overlay descriptor for the factory's worktree dialog (`part: "worktree"`).
export const worktreeOverlaySpec = (worktreeProps) => ({
  mod: "factory",
  kind: "dialog",
  ...(worktreeProps.action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
  props: { part: "worktree", ...worktreeProps },
});

// Run git in `cwd` (optionally on remote machine `on`).
export const runGit = async (execFn, cwd, args, on, timeout) => {
  const result = await execFn("git", args, {
    cwd,
    ...(on ? { on } : {}),
    ...(timeout === undefined ? {} : { timeout }),
  });
  return {
    ok: result.code === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? result.stdout ?? "").trim(),
  };
};

// The repo a folder belongs to: its main checkout and name, and whether
// the folder is itself a linked worktree. Returns null outside git.
export const probeRepo = async (execFn, folder, on) => {
  const [top, common] = await Promise.all([
    runGit(execFn, folder, ["rev-parse", "--show-toplevel"], on),
    runGit(execFn, folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on),
  ]);
  if (!top.ok) {
    if (/^fatal: not a git repository\b/i.test(top.err)) return null;
    throw new Error(top.err || "git rev-parse --show-toplevel failed.");
  }
  if (!common.ok) throw new Error(common.err || "git rev-parse --git-common-dir failed.");
  return repoFromRevParse(top.out, common.out);
};

// Best-effort checkout kind ("main" | "linked" | null) for space menu probing.
export const probeCheckoutKind = async (execFn, folder, on) => {
  if (!folder) return null;
  try {
    return (await probeRepo(execFn, folder, on))?.kind ?? null;
  } catch {
    return null;
  }
};
