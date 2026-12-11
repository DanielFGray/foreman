import { describe, expect, test } from "bun:test";
import { setupOf } from "./setup.js";

const ok = (name) => ({ name, ok: true, detail: "fine" });

describe("setupOf", () => {
  test("every check passing draws no card", () => {
    expect(setupOf([ok("config"), ok("hc")])).toBeNull();
    expect(setupOf([])).toBeNull();
  });

  test("a failing fleet-level check is a line with its fix", () => {
    const setup = setupOf([
      ok("config"),
      { name: "reviewer", ok: false, detail: "there are no reviewers", fix: "foreman reviewers add <model>" },
    ]);
    expect(setup.lines).toEqual([
      { name: "reviewer", detail: "there are no reviewers", fix: "foreman reviewers add <model>", button: null },
    ]);
  });

  test("a check about one project is left to its card", () => {
    const undrawn = { name: "pipeline app", ok: false, detail: "none drawn", fix: "x", project: "app" };
    expect(setupOf([ok("hc"), undrawn])).toBeNull();
  });

  test("a paused fleet gets a resume button, an idle one does not", () => {
    const paused = { name: "policy", ok: false, detail: "the fleet is paused", fix: "foreman policy resume", act: "resume" };
    const idle = { name: "policy", ok: false, detail: "idle", fix: "foreman policy set author on" };
    expect(setupOf([paused]).lines[0].button).toEqual({ label: "resume", call: "PolicyResume" });
    expect(setupOf([idle]).lines[0].button).toBeNull();
  });
});
