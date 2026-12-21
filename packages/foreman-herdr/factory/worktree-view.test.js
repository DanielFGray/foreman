// The worktree dialog against a real git repository: its keys and its input
// reach git and herdr the way the app drives them.
import { beforeAll, afterAll, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gpuiBase, gpuiKit, herdr, renderElements } from "../foreman/gpui-stub.js";
import { worktreeIn } from "../../foreman/src/paths.ts";

const base = mkdtempSync(join(tmpdir(), "worktree-view-"));
const mainDir = join(base, "demo");
const sh = (args, cwd) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
let propsNow = {};
let spaceList = [];
const ran = [];
const closed = [];
mock.module("herdr", herdr({
  exec: async (cmd, args, { cwd } = {}) => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
  readTextFile: async () => null,
  home: () => base,
  props: () => propsNow,
  spaces: () => spaceList,
  run: (c, a) => ran.push([c, a]),
  closeOverlay: (o) => closed.push(o),
}));
mock.module("gpui-kit", gpuiKit);
class InputState {
  static new(o) { const s = new InputState(); s.v = o.value; s.h = {}; return s; }
  on(n, f) { this.h[n] = f; }
  value() { return this.v; }
  focus() {}
}
mock.module("gpui-base", () => ({ ...gpuiBase(), InputState }));
const { initWorktree, worktreeView } = await import("./worktree-view.js");

const open = async (p) => {
  propsNow = { overlay: "ov", ...p };
  const view = {};
  const jobs = [];
  const cx = { spawn: (f) => jobs.push(f(cx)), notify() {}, focus_handle: () => ({ focus() {} }), sleep: async () => {}, timer: { after() {} }, stop_propagation() {} };
  initWorktree(view, cx);
  const settle = async () => { while (jobs.length) await jobs.shift(); };
  await settle();
  const key = async (k) => { renderElements(() => worktreeView({}, view)).attributes.on_key_down({ key: k }, cx); await settle(); };
  return { view, cx, settle, key };
};

beforeAll(() => {
  sh(["init", "-b", "main", mainDir]);
  sh(["config", "user.email", "t@example.com"], mainDir); sh(["config", "user.name", "T"], mainDir);
  writeFileSync(join(mainDir, "a"), "a\n"); sh(["add", "a"], mainDir); sh(["commit", "-m", "i"], mainDir);
  spaceList = [{ id: "s1", name: "demo", folder: mainDir, tabs: [] }];
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const target = worktreeIn(join(base, ".herdr/worktrees"), mainDir, "ts-abc123");

test("new: creates the worktree where foreman would put the task's", async () => {
  const d = await open({ space: "s1", action: "new" });
  expect(d.view.wtRepo.kind).toBe("main");
  d.view.wtInput.v = "foreman/ts-abc123"; d.view.wtInput.h.change({}, d.cx);
  d.view.wtInput.h.submit({}, d.cx); await d.settle();
  expect(d.view.wtError).toBe("");
  expect(existsSync(join(target, "a"))).toBe(true);
  expect(ran.at(-1)).toEqual(["space.new", { folder: target, machine: "", tab: undefined, argv: undefined }]);
  expect(closed.at(-1)).toBe("ov");
});

test("remove on the main checkout does nothing", async () => {
  const d = await open({ space: "s1", action: "remove" });
  const before = ran.length;
  await d.key("enter");
  expect(ran.length).toBe(before);
  expect(existsSync(mainDir)).toBe(true);
});

test("open: lists both checkouts and selects the open space", async () => {
  spaceList = [...spaceList, { id: "s2", name: "wt", folder: target, tabs: [] }];
  const d = await open({ space: "s1", action: "open" });
  expect(d.view.wtList.map((c) => c.path)).toEqual([mainDir, target]);
  await d.key("down"); await d.key("enter");
  expect(ran.at(-1)).toEqual(["space.select", { id: "s2" }]);
});

test("remove: a clean worktree that turned dirty asks again, then removes", async () => {
  const d = await open({ space: "s2", action: "remove" });
  expect(d.view.wtDirty).toBe(false);
  writeFileSync(join(target, "new"), "x\n");
  await d.key("enter");
  expect(d.view.wtError).toMatch(/changed since/);
  expect(existsSync(target)).toBe(true);
  await d.key("enter");
  expect(d.view.wtError).toBe("");
  expect(existsSync(target)).toBe(false);
  expect(ran.at(-1)).toEqual(["space.close", { id: "s2", confirmed: true }]);
  expect(sh(["branch", "--list", "foreman/ts-abc123"], mainDir).stdout).toContain("foreman/ts-abc123");
});

test("locked worktree is refused", async () => {
  sh(["worktree", "add", target, "foreman/ts-abc123"], mainDir);
  sh(["worktree", "lock", "--reason", "busy", target], mainDir);
  const d = await open({ space: "s2", action: "remove" });
  await d.key("enter");
  expect(d.view.wtError).toBe("This worktree is locked: busy");
  expect(existsSync(target)).toBe(true);
});
