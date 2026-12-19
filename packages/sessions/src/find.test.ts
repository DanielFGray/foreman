import { describe, expect, test } from "bun:test";
import { chooseSession, continuesLast, harnessOf, sessionIdFromArgv } from "./find";
import type { Found } from "./types";

const ID = "c7b32a82-ebf5-4ec0-898e-c38602ed7187";

describe("sessionIdFromArgv", () => {
  test("reads --resume, --session-id and the = forms", () => {
    expect(sessionIdFromArgv(["claude", "--resume", ID, "--no-chrome"])).toBe(ID);
    expect(sessionIdFromArgv(["claude", "--session-id", ID])).toBe(ID);
    expect(sessionIdFromArgv(["claude", `--resume=${ID}`])).toBe(ID);
    expect(sessionIdFromArgv(["agy", "--conversation", ID])).toBe(ID);
    expect(sessionIdFromArgv(["opencode", "-s", "ses_abc123"])).toBe("ses_abc123");
  });

  test("reads the id after codex's resume subcommand", () => {
    expect(sessionIdFromArgv(["codex", "resume", ID])).toBe(ID);
  });

  test("a launch with no id, or a search term, names nothing", () => {
    expect(sessionIdFromArgv(["claude", "--no-chrome", "--model=opus"])).toBeNull();
    expect(sessionIdFromArgv(["claude", "--resume", "auth bug"])).toBeNull();
    expect(sessionIdFromArgv(["claude", "--resume"])).toBeNull();
    expect(sessionIdFromArgv(["claude", `--model=${ID}`])).toBeNull();
  });
});

describe("harnessOf", () => {
  test("app name first, then the program", () => {
    expect(harnessOf({ app: "claude-code", argv: [] })).toBe("claude");
    expect(harnessOf({ app: "antigravity", argv: ["agy"] })).toBe("antigravity");
    expect(harnessOf({ app: null, argv: ["/usr/bin/agy", "-i", "hi"] })).toBe("antigravity");
    expect(harnessOf({ app: null, argv: ["/home/u/.local/bin/codex", "resume"] })).toBe("codex");
    expect(harnessOf({ app: "zsh", argv: ["zsh"] })).toBeNull();
  });
});

test("continuesLast", () => {
  expect(continuesLast(["claude", "--continue"])).toBe(true);
  expect(continuesLast(["claude"])).toBe(false);
});

describe("chooseSession", () => {
  const session = (id: string, over: Partial<Found>): Found => ({
    source: "claude",
    id,
    paths: [`/x/${id}.jsonl`],
    title: null,
    cwd: "/work/app",
    updated: 0,
    startedAt: 0,
    ...over,
  });

  test("picks the newest session in the folder that began after the terminal", () => {
    const picked = chooseSession(
      [
        session("before", { startedAt: 500, updated: 9000 }),
        session("old-mine", { startedAt: 1100, updated: 1200 }),
        session("newest", { startedAt: 1500, updated: 3000 }),
        session("elsewhere", { startedAt: 1500, updated: 9999, cwd: "/work/other" }),
      ],
      "/work/app",
      1000,
    );
    expect(picked?.id).toBe("newest");
  });

  test("none after the terminal's creation, or none with a known start, is no session", () => {
    expect(chooseSession([session("a", { startedAt: 10 })], "/work/app", 1000)).toBeNull();
    expect(chooseSession([session("b", { startedAt: null })], "/work/app", 0)).toBeNull();
    expect(chooseSession([], "/work/app", 0)).toBeNull();
  });
});
