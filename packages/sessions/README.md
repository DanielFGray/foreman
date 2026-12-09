# sessions

Reads agent CLI session history: the last turns of one session, and which session a running agent is in. It writes nothing and uses no network. It is plain TypeScript on Bun (opencode's database is read with `bun:sqlite`).

Where each harness keeps its sessions. Each honours its own override.

| Harness     | Location                                                                                      | Override            |
| ----------- | --------------------------------------------------------------------------------------------- | ------------------- |
| Claude Code | `~/.claude/projects/<cwd, non-alphanumerics as dashes>/<id>.jsonl`                            | `CLAUDE_CONFIG_DIR` |
| Codex       | `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`                                      | `CODEX_HOME`        |
| Cursor      | `~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`, metadata in `~/.cursor/chats/` | `CURSOR_HOME`       |
| opencode    | `$XDG_DATA_HOME/opencode/opencode.db` (default `~/.local/share/opencode/`)                    | `XDG_DATA_HOME`     |

Entry points (`src/index.ts`):

- `locateSession(launch)` finds a terminal's session. The id comes from the launch line (`--resume <id>`, `--session-id <id>`, `codex resume <id>`). Without one, it is the harness's newest session in the terminal's folder that began at or after the terminal was created.
- `lastTurns(found, n)` returns the last `n` asks, reports and one-line notes, oldest first. It reads only the tail of the transcript and caches by path and last write.
- `resolve`, `load` and `recent` are the adapters' full-session readers.
