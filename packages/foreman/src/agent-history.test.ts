import { describe, expect, test } from "@effect/vitest";
import { Schema as S } from "effect";
import { launchOf } from "./agent-history.ts";
import { AgentHistoryView } from "./agent-history-view.ts";
import { HandTerminal } from "./runs-record.ts";

/** What `hc get <terminal> --json` prints for a Claude Code terminal, trimmed to the fields foreman reads. */
const printed = JSON.stringify({
  address: "t2nd",
  cwd: "/work/shell-cwd",
  created_ms: 1795707748204,
  foreground: {
    argv: ["/bin/claude", "--resume", "c7b32a82-ebf5-4ec0-898e-c38602ed7187"],
    cwd: "/work/app",
    name: "claude",
    pid: 1,
  },
  status: { app: "claude-code", state: "idle" },
  labels: {},
});

describe("launchOf", () => {
  const terminal = S.decodeUnknownSync(S.fromJsonString(HandTerminal))(printed);

  test("reads the app, argv, the program's folder and the creation time", () => {
    expect(launchOf(terminal)).toEqual({
      app: "claude-code",
      argv: ["/bin/claude", "--resume", "c7b32a82-ebf5-4ec0-898e-c38602ed7187"],
      cwd: "/work/app",
      createdMs: 1795707748204,
    });
  });

  test("falls back to the terminal's folder when no program runs in front", () => {
    const bare = S.decodeUnknownSync(HandTerminal)({
      address: "t1",
      cwd: "/work/shell-cwd",
      created_ms: 5,
      labels: {},
    });
    expect(launchOf(bare)).toEqual({ app: null, argv: [], cwd: "/work/shell-cwd", createdMs: 5 });
  });
});

test("a history view decodes the turn kinds and no other", () => {
  const decode: (input: unknown) => unknown = S.decodeUnknownSync(AgentHistoryView);
  const view = { source: "claude", sessionId: "s", turns: [{ kind: "note", text: "x" }] };
  expect(decode(view)).toEqual(view);
  expect(() => decode({ ...view, turns: [{ kind: "tool", text: "x" }] })).toThrow();
});
