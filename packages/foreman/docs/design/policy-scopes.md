# Step modes at a scope

A step's permission for one task is a mode (`on`/`ask`/`off`) set at a level of
specificity, replacing grants, the project overrides' separate reading and the
approval store with one concept.

## Why the grant went away

A grant answered two questions with one record: which queued tasks may enter
the pipeline (admission), and whether a task already in it may pass a gate. Its
admission count forced the dispatcher to remember `admitted` in the policy
file, keep covering admitted tasks, and expire spent grants — three write
paths, each of which could lose a race with an operator's edit.

The operator confirmed that no start count is needed: choosing scopes (task,
epic, project) is enough. With the count gone, admission and gating are the
same question, and none of that bookkeeping is needed.

## The levels

`permit()` reads the most specific mode set, in this order:

1. the task's own entry in `scopes` (keyed by the task's id),
2. its nearest epic's, then outer epics', walked through the tracker's
   `parent` links,
3. the project's (`projects.<p>.steps`, unchanged),
4. the default.

One entry per scope; a scope can narrow as well as widen (`off` on an epic
while the project is `on`). `modeForTask` in `src/policy.ts` is that read; the
result carries the scope id that decided, which is what the published views
show.

The task's chain of scopes is built per reading (`scopeChainsOf`), since an
epic's descendants change as work is filed. A task stays under its epic until
it is done, so a scope covers its work to the end with no record of which
tasks it started — and an open epic with no tasks yet keeps its modes for
tasks filed later. `off` denies; `on` runs; `ask` reports the task as waiting
for one approval, and `foreman approve <id>` sets the task's own mode for the
asked step to `on`. No other approval store exists.

## The file

`grants` is gone from the policy file. The new key `scopes` is a record from a
task or epic id to a partial map of step to mode:

```json
"scopes": {
  "ep-1234": { "author": "on", "review": "on" },
  "ts-abcd": { "land": "off" }
}
```

Writes are checked: setting a mode on a scope the tracker cannot find is
refused at write time (`policy set ... --scope <id>` looks the id up first), so
a typo cannot leave a mode that silently reaches nothing. Clearing a scope's
mode (one step or all, `policy clear --scope <id>`) deletes only what is there.

The dispatcher's only write to the policy file is cleanup: it drops a scope
whose task or epic is closed (`done`/`canceled`) or gone from the tracker. It
keeps no count, so a lost or repeated write costs nothing. The cleanup stops a
finished task's approval from authorising it after a reopen, and stops
finished scopes from keeping an idle fleet `running`.

`modeOf` reads three states as before: `idle` is every step off at every
level; `running` is a step not off by default, for an unpaused project, or for
a scope.

## The published shape

The per-task `grant: {scope, steps, left}` and the board's `grantSteps` are
replaced by the effective mode source: each placement carries `modes`, one
entry per gated step, with the mode and the scope id that decided it (`null`
when the project or the default did); each published project carries
`heldSteps`, the gated steps the policy holds at project level — the ones a
task's own mode can widen. A front end sets a task's own mode with
`PolicySet` and clears a scope's own modes with `PolicyClear`; `PolicyGrant`
and `PolicyRevoke` are gone.
