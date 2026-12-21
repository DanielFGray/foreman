// What git says about a space's folder, so the space menu (`openSpaceMenu` in
// `show.js`) knows which worktree items to offer. The worktree dialog itself is
// herdr-app's shipped `worktree` mod; this reads only enough to choose its props.

// Where a space is now: its first terminal's live folder, else where it was made.
export const spaceFolder = (space, allPanes = []) => {
  if (!space) return null;
  const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
  return allPanes.find((pane) => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder || null;
};

// The checkout `folder` is in, on machine `on` (null: this one): its `top`
// folder, and `kind` "main" for a repository's own checkout or "linked" for a
// worktree of it. Null outside git, and null when git fails or outlasts
// `timeout` ms, so a machine that cannot answer gets a menu without worktree
// items rather than no menu.
export const probeCheckout = async (exec, folder, on, timeout) => {
  if (!folder) return null;
  const git = (args) => exec("git", args, { cwd: folder, timeout, ...(on ? { on } : {}) });
  try {
    const [top, common] = await Promise.all([
      git(["rev-parse", "--show-toplevel"]),
      git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ]);
    if (top.code !== 0 || common.code !== 0) return null;
    const topFolder = top.stdout.trim();
    // A repository's own checkout keeps its git folder inside it as `.git`; a
    // linked worktree's common git folder lies in the main checkout.
    return { top: topFolder, kind: common.stdout.trim() === `${topFolder}/.git` ? "main" : "linked" };
  } catch {
    return null;
  }
};
