// The worktree dialog (`part: "worktree"`): create, open, or remove a git
// worktree for a space (or a repo folder without an open space).
// Props: `{ space, action: "new" | "open" | "remove" }` or `{ folder, machine }`;
// optional `{ branch, tab, argv }`.
// Adapted from herdr-app's bundled `worktree` mod (Apache-2.0; see NOTICE).
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  home,
  panes,
  props,
  readTextFile,
  run,
  spaces,
  terminals,
} from "herdr";
import {
  filterCheckouts,
  formatAgo,
  parseWorktrees,
  probeRepo,
  resolveWorktreeRoot,
  runGit,
  spaceFolder,
  spaceOfCheckout,
  tildePath,
  worktreeAddArgs,
  worktreeLock,
  worktreePath,
  worktreeRemoveArgs,
} from "./worktree.js";

const git = (cwd, args, on, timeout) => runGit(exec, cwd, args, on, timeout);

// Every checkout of a repo (`git worktree list`), main first then most recent.
async function loadCheckouts(repo, on) {
  const [list, refs] = await Promise.all([
    git(repo.main, ["worktree", "list", "--porcelain"], on),
    git(repo.main, ["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads"], on),
  ]);
  if (!list.ok) throw new Error(list.err || "git worktree list failed.");
  return parseWorktrees(list.out, refs.out);
}

// Submodule repos git keeps for a checkout (nested ones too).
async function modules(gitDir, config, on, out = [], parent = "") {
  const keys = await git(
    gitDir,
    ["--git-dir", gitDir, "config", ...config, "-z", "--get-regexp", "^submodule\\..*\\.path$"],
    on,
  );
  if (!keys.ok) return out;
  for (const record of keys.out.split("\0").filter(Boolean)) {
    const at = record.indexOf("\n");
    const name = record.slice("submodule.".length, at - ".path".length);
    const dir = `${gitDir}/modules/${name}`;
    if (!(await git(gitDir, ["--git-dir", dir, "rev-parse", "--git-dir"], on)).ok) continue;
    const pinned = await git(gitDir, ["--git-dir", gitDir, "rev-parse", `HEAD:${record.slice(at + 1)}`], on);
    out.push({ name: parent + name, dir, pinned: pinned.ok ? pinned.out : "" });
    if ((await git(gitDir, ["--git-dir", dir, "cat-file", "-e", "HEAD:.gitmodules"], on)).ok) {
      await modules(dir, ["--blob", "HEAD:.gitmodules"], on, out, `${parent + name}/`);
    }
  }
  return out;
}

// Submodules with commits that exist nowhere else (not on a remote, not pinned).
async function submodules(top, on) {
  const gitDir = await git(top, ["rev-parse", "--absolute-git-dir"], on);
  if (!gitDir.ok) throw new Error(gitDir.err || "git rev-parse failed.");
  const mods = await modules(gitDir.out, ["--file", `${top}/.gitmodules`], on);
  const unpushed = [];
  for (const mod of mods) {
    const local = await git(
      gitDir.out,
      ["--git-dir", mod.dir, "rev-list", "-n1", "--all", "--not", "--remotes", ...(mod.pinned ? [mod.pinned] : [])],
      on,
    );
    if (!local.ok) throw new Error(local.err || `Couldn't check submodule ${mod.name}.`);
    if (local.out) unpushed.push(mod.name);
  }
  return { mods, unpushed };
}

const currentSpace = () => {
  const p = props() ?? {};
  return (
    spaces().find((space) => space.id === p.space) ??
    (p.folder ? { folder: p.folder, machine: p.machine ?? null, name: "" } : undefined)
  );
};

const close = () => closeOverlay(props()?.overlay);

export const initWorktree = (view, cx) => {
  const p = props() ?? {};
  const space = currentSpace();
  view.wtOn = space?.machine ?? null;
  view.wtHome = view.wtOn ? null : home();
  view.wtOpening = p.action === "open";
  view.wtRemoving = p.action === "remove";
  view.wtText = p.branch ?? "";
  view.wtList = undefined;
  view.wtAt = 0;
  view.wtInput = InputState.new({
    value: view.wtText,
    placeholder: view.wtOpening ? "filter worktrees" : "branch name",
  });
  view.wtInput.on("change", (_event, cx) => {
    view.wtText = view.wtInput.value();
    view.wtError = "";
    view.wtAt = 0;
    cx.notify();
  });
  view.wtInput.on("submit", (_event, cx) => go(view, cx));
  view.wtInputFocused = true;
  view.wtInput.on("focus", (_event, cx) => {
    view.wtInputFocused = true;
    cx.notify();
  });
  view.wtInput.on("blur", (_event, cx) => {
    view.wtInputFocused = false;
    cx.notify();
  });
  view.wtHandle = cx.focus_handle();
  view.wtHandle.focus();
  if (!view.wtRemoving) view.wtInput.focus();
  view.wtBusy = false;
  view.wtError = "";
  view.wtRepo = undefined;
  view.wtDirty = false;
  view.wtUnpushed = [];
  view.wtClosingTerminals = null;
  if (checking()) return;

  cx.spawn(async (cx) => {
    try {
      if (view.wtOn) {
        let result;
        try {
          result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: view.wtOn });
        } catch {}
        if (!result || result.code !== 0 || !result.stdout.trim()) {
          result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], {
            on: view.wtOn,
          });
        }
        if (result.code !== 0 || !result.stdout.trim()) {
          throw new Error("Could not find the remote home folder.");
        }
        view.wtHome = result.stdout.trim().replace(/\\/g, "/");
      }
      if (!view.wtOpening && !view.wtRemoving) {
        const raw = await readTextFile(`${appHome()}/settings.json`);
        view.wtRoot = resolveWorktreeRoot(raw, view.wtHome);
      }
      view.wtFolder = p.folder || spaceFolder(currentSpace(), panes()) || view.wtHome;
      const repo = await probeRepo(exec, view.wtFolder, view.wtOn);
      if (repo && view.wtRemoving) {
        view.wtDirty =
          (await git(repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], view.wtOn))
            .out !== "";
        view.wtUnpushed = (await submodules(repo.top, view.wtOn)).unpushed;
      }
      if (repo && view.wtOpening) view.wtList = await loadCheckouts(repo, view.wtOn);
      view.wtRepo = repo;
      cx.notify();
      view.wtHandle.focus();
      if (!view.wtRemoving) cx.timer.after(100, () => view.wtInput.focus());
      if (p.branch) await work(view, cx);
    } catch (error) {
      view.wtRepo = null;
      view.wtError = String(error);
      cx.notify();
    }
  });
};

const go = (view, cx) => {
  if (view.wtBusy || !view.wtRepo) return;
  cx.spawn(async (cx) => work(view, cx));
};

const work = async (view, cx) => {
  if (view.wtBusy || !view.wtRepo || (view.wtRemoving && !view.wtRepo.linked)) return;
  view.wtBusy = true;
  view.wtError = "";
  cx.notify();
  try {
    view.wtError = view.wtRemoving ? await removeWorktree(view, cx) : await createWorktree(view);
  } catch (error) {
    view.wtError = String(error);
  }
  view.wtBusy = false;
  if (!view.wtError) close();
  cx.notify();
};

const createWorktree = async (view) => {
  const branch = view.wtText.trim();
  if (!branch) return "Type a branch name.";
  const path = worktreePath(view.wtRoot, view.wtRepo.name, branch);
  const exists = (await git(view.wtRepo.main, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], view.wtOn)).ok;
  const result = await git(view.wtRepo.top, worktreeAddArgs(path, branch, exists), view.wtOn, 600_000);
  if (!result.ok) return result.err || "git worktree add failed.";
  const p = props() ?? {};
  run("space.new", { folder: path, machine: view.wtOn ?? "", tab: p.tab, argv: p.argv });
  return "";
};

const openCheckout = (view, checkout) => {
  if (!checkout) return;
  close();
  const existing = spaceOfCheckout(checkout.path, view.wtList ?? [], view.wtOn, spaces(), panes());
  if (existing) run("space.select", { id: existing.id });
  else run("space.new", { folder: checkout.path, machine: view.wtOn ?? "" });
};

const removeWorktree = async (view, cx) => {
  const space = currentSpace();
  const status = await git(
    view.wtRepo.top,
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"],
    view.wtOn,
  );
  if (!status.ok) return status.err || "git status failed.";
  const { mods, unpushed } = await submodules(view.wtRepo.top, view.wtOn);
  const changed =
    (status.out && !view.wtDirty) || unpushed.some((name) => !view.wtUnpushed.includes(name));
  view.wtDirty ||= status.out !== "";
  view.wtUnpushed = [...new Set([...view.wtUnpushed, ...unpushed])];
  if (changed) return "It changed since this opened. Enter again removes it anyway.";

  const list = await git(
    view.wtRepo.main,
    ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"],
    view.wtOn,
  );
  if (!list.ok) return list.err || "git worktree list failed.";
  const lock = worktreeLock(list.out, view.wtRepo.top);
  if (lock !== null) return lock === "" ? "This worktree is locked." : `This worktree is locked: ${lock}`;

  if (space?.id) {
    const tabs = new Set(space.tabs.map((tab) => tab.id));
    view.wtClosingTerminals = new Set(
      panes()
        .filter((pane) => pane.terminal && tabs.has(pane.tab))
        .map((pane) => pane.terminal),
    );
    run("space.close", { id: space.id, confirmed: true });
  }
  const deadline = Date.now() + 10_000;
  while (
    view.wtClosingTerminals?.size &&
    terminals().some((term) => term.state === "live" && view.wtClosingTerminals.has(term.address))
  ) {
    if (Date.now() >= deadline) return "The space's terminals haven't stopped yet. Press Enter to check again.";
    await cx.sleep(50);
  }
  const result = await git(
    view.wtRepo.main,
    worktreeRemoveArgs(view.wtRepo.top, { dirty: view.wtDirty, hasSubmodules: mods.length > 0 }),
    view.wtOn,
    600_000,
  );
  if (!result.ok) return result.err || "git worktree remove failed.";
  return "";
};

const handleKey = (view, event, cx) => {
  if (event.key === "escape") return close();
  if (view.wtOpening) {
    const rows = filterCheckouts(view.wtList, view.wtText);
    const n = rows.length;
    if (event.key === "enter") openCheckout(view, rows[view.wtAt]);
    else if ((event.key === "down" || event.key === "up") && n) {
      view.wtAt = (view.wtAt + (event.key === "down" ? 1 : n - 1)) % n;
    } else return;
    cx.stop_propagation();
    return cx.notify();
  }
  if (event.key === "enter" && view.wtRemoving) return go(view, cx);
};

const renderOpen = (t, view) => {
  const repo = view.wtRepo;
  const all = view.wtList ?? [];
  const rows = filterCheckouts(all, view.wtText);
  const spaceList = spaces();
  const paneList = panes();
  const row = (checkout, index) => {
    const selected = index === view.wtAt;
    const there = spaceOfCheckout(checkout.path, all, view.wtOn, spaceList, paneList);
    return v_flex()
      .id(`wt-${index}`)
      .flex_none()
      .h(44)
      .px(10)
      .justify_center()
      .rounded(7)
      .cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .when(!selected, (el) => el.hover((style) => style.bg(t.hover)))
      .on_click(() => openCheckout(view, checkout))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(checkout.branch ?? "detached"))
          .when(checkout.main, (el) =>
            el.child(div().flex_none().text_size(11).text_color(t.dim).child("main checkout")),
          )
          .when(Boolean(there), (el) =>
            el.child(div().flex_none().text_size(11).text_color(t.accent).child("open")),
          )
          .when(!there && checkout.at > 0, (el) =>
            el.child(div().flex_none().text_size(11).text_color(t.dim).child(formatAgo(checkout.at))),
          ),
      )
      .child(div().truncate().text_size(11.5).text_color(t.dim).child(tildePath(checkout.path, view.wtHome ?? "")));
  };
  const count = rows.length === all.length ? `${all.length} checkouts` : `${rows.length}/${all.length} checkouts`;
  return v_flex()
    .id("worktree")
    .track_focus(view.wtHandle)
    .on_key_down((event, cx) => handleKey(view, event, cx))
    .size_full()
    .p(16)
    .gap(10)
    .bg(t.popover)
    .text_size(13)
    .child(
      h_flex()
        .child(div().flex_1().font_semibold().text_color(t.foreground).child(`Open worktree${repo ? ` of ${repo.name}` : ""}`))
        .child(div().text_size(11).text_color(t.dim).child(repo ? count : "")),
    )
    .when(repo === undefined || (repo && view.wtList === undefined), (el) =>
      el.child(div().text_color(t.muted).child("…")),
    )
    .when(repo === null && !view.wtError, (el) =>
      el.child(
        div()
          .text_color(t.muted)
          .child(`${view.wtFolder ? tildePath(view.wtFolder, view.wtHome ?? "") : "This folder"} is not in a git repository.`),
      ),
    )
    .when(Boolean(view.wtError), (el) => el.child(div().text_color(t.blocked).child(view.wtError)))
    .when(Boolean(repo && view.wtList), (el) =>
      el
        .child(
          Input.new(view.wtInput)
            .h(32)
            .px(10)
            .items_center()
            .rounded(6)
            .border(1)
            .border_color(view.wtInputFocused ? t.accent : t.input)
            .bg(t.background)
            .text_color(t.foreground),
        )
        .child(
          div()
            .relative()
            .flex_1()
            .min_h(0)
            .child(
              v_flex()
                .id("wt-list")
                .size_full()
                .overflow_y_scroll()
                .children(rows.map(row))
                .when(rows.length === 0, (el) =>
                  el.child(div().p(10).text_color(t.dim).child("No matching worktrees.")),
                ),
            )
            .child(Scrollbar.vertical("wt-list").absolute().inset_0()),
        ),
    )
    .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("↑↓ choose · ↵ open · esc close"));
};

export const worktreeView = (t, view) => {
  if (view.wtOpening) return renderOpen(t, view);
  const remove = view.wtRemoving;
  const space = currentSpace();
  const repo = view.wtRepo;
  const title = remove ? `Remove worktree ${space?.name ?? ""}?` : `New worktree${repo ? ` of ${repo.name}` : ""}`;
  const detail =
    repo === undefined
      ? "…"
      : repo === null
        ? `${view.wtFolder ? tildePath(view.wtFolder, view.wtHome ?? "") : "This folder"} is not in a git repository.`
        : remove
          ? !repo.linked
            ? "This is the repository's main checkout, not a worktree."
            : `Closes the space and deletes ${tildePath(repo.top, view.wtHome ?? "")}. The branch stays.`
          : `A new space on a checkout in ${tildePath(view.wtRoot ?? "", view.wtHome ?? "")}/${repo.name}/. A branch that exists is checked out; a new one starts from here.`;
  const blocked = !repo || (remove && !repo.linked);
  return v_flex()
    .id("worktree")
    .track_focus(view.wtHandle)
    .on_key_down((event, cx) => handleKey(view, event, cx))
    .size_full()
    .p(16)
    .gap(10)
    .bg(t.popover)
    .text_size(13)
    .child(div().font_semibold().text_color(t.foreground).child(title))
    .when(repo !== null || !view.wtError, (el) => el.child(div().text_color(t.muted).child(detail)))
    .when(remove && view.wtDirty, (el) =>
      el.child(div().text_color(t.blocked).child("It has uncommitted changes: they will be lost.")),
    )
    .when(remove && view.wtUnpushed.length > 0, (el) =>
      el.child(
        div()
          .text_color(t.blocked)
          .child(`Submodule ${view.wtUnpushed.join(", ")} has commits that aren't pushed anywhere: they will be lost.`),
      ),
    )
    .when(!remove && !blocked, (el) =>
      el.child(
        Input.new(view.wtInput)
          .h(32)
          .px(10)
          .items_center()
          .rounded(6)
          .border(1)
          .border_color(view.wtInputFocused ? t.accent : t.input)
          .bg(t.background)
          .text_color(t.foreground),
      ),
    )
    .when(Boolean(view.wtError), (el) => el.child(div().text_color(t.blocked).child(view.wtError)))
    .child(div().flex_1())
    .child(
      h_flex()
        .justify_end()
        .text_size(11)
        .text_color(t.dim)
        .gap(6)
        .when(view.wtBusy, (el) =>
          el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)),
        )
        .child(
          view.wtBusy
            ? "working…"
            : blocked
              ? "esc close"
              : remove
                ? "↵ remove · esc cancel"
                : "↵ create · esc cancel",
        ),
    );
};
