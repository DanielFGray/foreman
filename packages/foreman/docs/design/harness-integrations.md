# Harness integrations

Foreman learns what an agent does from the agent's hc terminal: the status
the harness reports, and the screen. Each harness also has an extension
surface that can report facts directly and enforce rules in code. This
record says which facts and rules each harness gives foreman, and through
which mechanism.

## The matrix

One row per integration, one column per harness. A cell is "yes: the
mechanism", "partial: what is missing" or "no".

| Integration | opencode | Claude Code | Codex |
| --- | --- | --- | --- |
| Terminal status (`state`, `app`, `kind`, `title`, `msg`) | yes: OSC 7501 from its TUI: `state`, `app`, the session `title`, and `kind` and `msg` while blocked (read from source) | partial: `state`, `app` and `msg` seen live; `kind` and `title` never seen | partial: `state`, `app`, and `kind` while blocked (read from source); no `title` or `msg` |

## Terminal status

Every harness above writes its own status to the terminal as an OSC 7501
record, and hc keeps the last one per terminal (`status` in `terminal.list`).
`AgentStatus` in `src/hc.ts` decodes every field the record has: `state`
(idle, working, done, blocked or error), `app`, `kind` (permission, question
or auth, only while blocked), `title`, `msg` and `progress`. Each pane of a
worker carries the words as its `report` (`src/fleet.ts`).

A blocked agent holds its slot until a person answers it, so the attention
view lists it as a `blocked` row, and the row's detail says what it asks
(`askOf`): the kind, then the message. A harness that reports neither still
gets the row, with "waiting for input".

This needs no plugin, so it is the base the plugins build on: a plugin adds
only a fact the status cannot carry.
