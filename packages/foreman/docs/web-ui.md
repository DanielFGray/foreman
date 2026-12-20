# The web UI

The **web UI** is foreman's UI server and the clients of its contract.
`foreman serve` runs the server, on this machine only. Two clients use it:

- the **factory floor**, a herdr-app mod (`packages/foreman-herdr/factory/`, see
  `docs/factory.md`), where the operator watches and drives the fleet;
- the **web app** (`packages/foreman-ui`), which serves two hash-selected views:
  - the **status page** (default view): the fleet, the rows that need the
    operator with their actions, and one line per project;
  - the **Factory `#floor` view** (`#floor` or `#floor?project=<name>`): one
    project's floor from `projectFloor` with live terminal cards beside the
    plugin HUD (`packages/foreman-ui/src/plugin/hud.ts`).

The operator's primary screen is herdr-app; the web app serves a browser for
either the status page (such as on a phone) or the `#floor` view. The pipeline,
models and composite editors that the web page held are gone from it; they
return as herdr-app mods over the same contract. Until then the herdr-app
Foreman pane (`packages/foreman-herdr/foreman/`) edits pipelines through the
CLI, as before.

## Terms

- **web app / status page**: the browser program in `packages/foreman-ui`,
  whose default view is the status page and whose `#floor` hash route shows
  one project's floor beside the plugin HUD.
- **factory floor**: the herdr-app mod in `packages/foreman-herdr/factory/`.
- **UI server**: the HTTP and WebSocket server inside `foreman serve` that
  serves the page and answers its calls.
- **contract**: the `RpcGroup` that the clients and the UI server share. Each
  procedure has Schemas for its payload, its success and its failure, so the
  contract is both the list of routes and the definition of every message.
- **verb**: one thing the operator can do, such as `PipelineEdit`,
  `PolicySlots` or `TaskAction`. Each verb is one plain Effect function in foreman.
  The `approve` and `return` actions apply to a displayed protected landing
  hold. Each sends that hold's identifier.
  The CLI command and the contract's handler both call it.
- **readings**: the dispatcher's published state, the `Published` value that
  `state.json` holds (`src/published.ts`).

## Libraries

- **The web app is React 19.** The server sends it at every path that names no
  file; the page switches by URL hash between the status page (default) and
  `#floor` (`packages/foreman-ui/src/App.tsx`).
- **The factory floor speaks the wire format by hand.** A herdr mod cannot load
  foreman's modules, so `packages/foreman-herdr/factory/rpc.js` writes Effect RPC's JSON
  messages itself: `Request`, an `Ack` per `Chunk`, and the `Exit` that ends a
  call or a stream.
- **Every string the server sends is one any client can hold.** The JSON is
  I-JSON (RFC 7493) with no U+0000: a lone UTF-16 surrogate or a NUL goes out
  as U+FFFD (`src/ui-serialization.ts`). A strict parser refuses a whole
  message over one lone surrogate, and a client whose strings end at NUL
  reads another string than the one sent. So a stream's text can differ from
  the matching command's `--json` output in those characters only.
- **Effect runs on both sides.** The page uses Effect 4's `Atom` with
  `@effect/atom-react` for state, `AtomRpc` for the contract's client, and
  `@effect/platform-browser` for the WebSocket. `@effect/atom-react` needs a
  matching `effect`, so every Effect runtime package in the workspace is
  pinned to 4.2.0 and moves together.

## The contract

`src/ui-contract.ts` in foreman holds the `RpcGroup`. foreman owns it because
its Schemas are foreman's: `Published`, `PipelineChange`, `Drawing`,
`Composites`, the policy and the ladder.

The procedures are of two kinds:

- **Streams**, which send a value at once and again at each change:
  - `Readings`: each new `Published` value with the current alert options.
  - `Factory`: the factory floor's view of each reading (`src/factory.ts`). A
    new connection gets a first reading at once that the reading alone draws -
    the placed tokens and the heavy queue, with no blocked tokens and no
    changes - so a page shows its boxes without waiting for the trackers and
    the git reads; the full factory of each reading follows, computed once per
    reading and shared by every connected client (`sharedFactory`,
    `src/ui-server.ts`).
  - `Hud`: what the factory mod's window bar shows of the fleet (`src/hud-view.ts`,
    built by `hudOf` in `src/factory.ts`): the dispatcher's state, running
    agents against slots, the count of the factory's alerts, the terminals of
    the tasks' live agents, free RAM and the machine's RAM, pressure, load and
    CPU. It is sent again only when a reading changes one of them, and it
    reads no tracker, so a bar in every space costs little.
  - `Events`: what happened in the fleet, one event at a time: the newest 50
    at once, then every later one, from the log each pipeline step writes
    (`src/fleet-events.ts`, `docs/design/events.md`).
  - `Doctor`: the checks `foreman doctor` prints (`src/doctor.ts`), from the
    same gather (`doctorNow`), sent again when they change.
  - `FloorLayout`: where the operator ordered each project's card on the floor
    (`src/floor-layout.ts`), read from `floor-layout.json` beside the config file
    (`FOREMAN_FLOOR_LAYOUT` overrides). The `FloorOrder { order }` call saves
    the new card order in one write. The same file also holds a separate
    `canvas` section of world-unit coordinates, apart from the floor's card
    order: a place per project (the origin of its box) and per terminal (its
    card's offset from its project's origin, keyed `address@created_ms`), per
    project its strip of terminal columns (each `{ cards, width? }`, with
    optional window share `1/3`, `1/2`, `2/3` or `1`), and panel placements.
    `CanvasPlace { projects, terminals, strips?, panels? }` sets or clears
    entries in that section in one write. No client in this repository
    currently reads or writes the `canvas` section or calls `CanvasPlace`; the
    section and RPC remain in the contract until a follow-up decides whether a
    remaining client needs them.
  - `Pipeline { project }`: what `foreman pipeline show --json` prints for the
    project, sent again when a change to the pipelines, drafts or commands file
    changes it.
  - `Queue { project }`: what `foreman queue --json` prints, sent again with
    each reading.
  - `QueueAdd { id }`, `QueueRemove { id }`, `QueueMove { id, position }`:
    the work-queue writes `foreman queue add|rm|move` makes, each replying
    with the queue. A fleet worker is refused, as every policy write is.
- **Verbs**, which reply once. `AgentHistory { terminal, turns }` reads the last
  `turns` (default 4) of the agent in an hc terminal and replies
  `{ source, sessionId, turns: [{ kind: ask | report | note, text }] }`, or null
  when no session can be told. Tool calls are left out; a report is a turn of
  more than one line, a note a one-line turn. The terminal comes from
  `hc get <terminal> --json` (through `readTerminal`); the `sessions` package
  finds the session: its id from the launch line (`--resume`, `--session-id`,
  `codex resume`), else the harness's newest session in the terminal's folder
  that began at or after the terminal was created, since several agents can
  share a checkout. It is null for a terminal that runs no known harness
  (`status.app`, else the program in the launch line), a launch that names no
  id with no session of its folder begun since, or a transcript it cannot read.
  The read takes the end of the transcript only (256 KiB, growing to 16 MiB when
  those hold too few turns) and is cached by file and last write. The set of
  the other verbs is what the Foreman pane runs
  (`rg 'foreman\(' packages/foreman-herdr/foreman`). The editor verbs have no client until the
  herdr-app editors land; they stay, tested, for them:
  - pipeline: show, edit, save, discard, instructions, prompt, trace,
    simulate, graph;
  - composite: show, edit, save, discard, prompt;
  - policy: set, clear, slots, pause and resume;
  - ladder: list, add, move, level, enable, disable, thinking;
  - reviewers: add, remove, thinking;
  - tasks: show and dispatch, and `TaskAction`, one verb for every row action
    in `ACTIONS_LIST` (`src/view-names.ts`). Its payload is the row key and a
    `RowAction`: `complete` takes a reason, `kill` an optional reason,
    `intervene` how to resume and an optional rung, and the others nothing;
  - `TaskChanges { id }` and `TaskDiff { id, path }` (`src/task-changes.ts`):
    what a task has changed wherever it works. `TaskChanges` replies
    `{ id, project, workspace, directory, base, files, summary }`: the files
    from the task's base (`Repository.base`, or a direct task's first author
    run's base) to its working tree, committed and uncommitted together, one
    row per file `{ path, added, removed, state }` (counts are null for a binary
    file; `state` is `uncommitted` when the working tree differs from the last
    commit in that path). `workspace` is `worktree`, `branch` (the checkout has
    the task's branch out) or `direct` (the checkout, for a task whose route has
    no branch); a branch no checkout has out shows its commits alone, with a
    null `directory`. `summary` is `{ files, added, removed, uncommitted }`, and
    is also each Factory token's `changes` (null for a task with no placement
    or whose changes cannot be read). `TaskDiff` replies one listed file's diff,
    cut at 256 KiB. Git is asked through `Repository` with no lock and no write
    under `.git`.
  - `Production { range, launcher, project }`: the production tab's
    `ProductionView` (`src/production-view.ts`), described below.

### The Production verb

`Production` answers what the fleet turned out over a range (1h to 30d, or
`all`): per step, how many authored, reviewed, checked and landed, with a
series of 60 buckets and the time runs took; what each model spent; the agent
runs that were wasted; each block's passed runs per hour; and the
throughput the web floor draws: landings, every closed author run, and the
reviews that returned a task, each as a total, a rate per hour and a series of
per-hour rates.

`src/production.ts` folds the numbers and does no I/O; `src/production-command.ts`
reads them. Every count comes from the runs table (`Records.closedSince`),
bucketed by the run's close, except `landed`. A landing records no run, so a
task counts as landed when it is done in the tracker and an author run of it
has the outcome `committed` or `answered`. It counts once, at the done task's
last activity. The read therefore also fetches the runs of each task done in
the range, because its author run may have closed before the range began.

The launcher filter keeps runs that have a rung (`foreman`) or none (`hand`);
checks have no rung and count under `all` and `foreman`. The project filter
applies to steps, models, waste and landed. Blocks and the project list
ignore it, so the floor can label every line. A measure a harness may leave
out (cost, tokens, minutes) carries its coverage: the runs that reported it
out of the runs counted.

A verb's failure is its tagged error, the same one the CLI prints. A refused
`PipelineEdit` therefore replies with the problems that `problemsOf` names.

## One code path per verb

Today the work of each CLI command is inside its `Command.make` handler, with
private helpers (for example `freshDraft` and `runPipeline` in
`src/pipeline-command.ts`). Each verb moves out into an exported Effect function
that takes the decoded payload and returns the decoded result. The command
parses its arguments, calls the function and prints the result. The contract's
handler calls the same function. A handler holds no logic of its own.

The move is one change per command module, with that module's tests unchanged,
and it lands before the handlers for that module.

## The UI server

`src/ui-server.ts` gives one Layer: the HTTP router, the contract's handlers on
a WebSocket route (`RpcServer.layerProtocolWebsocket`, the JSON serialization
of `src/ui-serialization.ts`), and
the page's files. `foreman serve` provides it beside `supervise`.

- **Readings that live as long as serve.** `supervise` builds a new dispatcher
  after each failure, and each dispatcher has its own `state`. So serve makes a
  `SubscriptionRef<Published>` that lives as long as the process. `supervise`
  writes each reading and each published failure to it. The `state.json`
  writer and the `Readings` stream both read from that ref. A dispatcher
  failure leaves the page connected and shows the failure as the reading's
  state.
- **The page is built when serve starts.** The Layer runs `Bun.build` on
  `packages/foreman-ui/src/main.tsx` (a path relative to foreman's own
  checkout) for the browser target, and serves the outputs from memory. serve
  exits after each new commit on foreman's checkout, and its service starts it
  again, so the page always matches the code that serves it. No built files are
  committed. A build that fails is logged and stops the UI server only: the
  dispatcher runs on.
- **Listens on this machine only.** The server listens on `127.0.0.1`. The
  port is `FOREMAN_UI_PORT`, read through `Config`, with a default of `7341`.
  Another device reaches it only through a proxy on this machine, such as
  `tailscale serve`.
- **Origin and Host checks.** Any web page open in the operator's browser can
  open a WebSocket to `localhost`. DNS rebinding lets a page on another domain
  reach `127.0.0.1` with that domain's name. This server dispatches agents,
  changes the policy and lands code. So the server refuses each request and
  each WebSocket upgrade that its **gate** does not admit. The gate is a set
  of `Host` values and a list of page origins. A request is admitted when its
  `Host` is in the set and its `Origin` is absent or in the list. The refusal
  is 403 with no body. The Layer takes the gate as an input. `foreman serve`
  passes `serveGate`: `127.0.0.1:<port>` and `localhost:<port>` over http, and
  each name in `FOREMAN_UI_HOSTS` over https. That setting is a comma-separated
  list of names written exactly as the browser sends them in `Host`
  (`box.tailnet.ts.net`, or `box.tailnet.ts.net:8443` off port 443). It is
  empty by default. An extra name is https only, because `tailscale serve`
  serves only https. The page tests pass the origin of vitest's browser page,
  which serves the page under test. The check runs on every request in both
  cases.
- **Row actions use a one-shot dispatcher.** The UI server keeps no
  dispatcher of its own, because a second long-lived one would race the
  supervised one. `TaskAction` builds a Dispatcher for the one call from the
  UI server's services, reads the world once and acts on the row the key
  names, as `foreman <action> <id>` does in its own process.
- **Reconnect.** When the WebSocket closes, the page shows that it is
  disconnected, tries again each second, and reloads itself when a new
  connection succeeds, so it runs the code of the new serve.
- **Stop closes open page sockets.** Bun's graceful `server.stop()` waits for
  open WebSockets forever, so Effect's BunHttpServer finalizer never finished
  with a page connected. The workspace patches `@effect/platform-bun@4.2.0` so
  that finalizer calls `server.stop(true)`. Closing the UI server Layer
  finishes with a page still open and closes that page's socket. The serve
  integration must close this Layer when the process stops.

## The status page

- **One view.** The dashboard below, at every path. The page keeps no state of
  its own besides an open action form, the notification permission request
  and the previous reading’s Landed keys.
- **Theme.** The page follows the browser's light or dark setting, with colour
  tokens in CSS.

## The dashboard

The status page shows the whole fleet, in the order the operator acts on it
(`packages/foreman-ui/src/dashboard.ts` gives what it shows from one reading;
`dashboard.tsx` draws it). It reads only the `Readings` stream.

- **Header.** The dispatcher's state and the reading's age: `stale` once the
  reading is two minutes old, `no reading yet` before the first one, `failed`
  with the failure. Free memory and what the live agents hold. Drain
  (`PolicyDrain`) while running, Pause (`PolicyPause`) unless paused, and Resume
  (`PolicyResume`) unless running, and the agent limit
  (`PolicySlots`). A reply shows at once; the next reading replaces it. Policy
  steps run automatically. The fallback setting lives in the CLI and the
  policy file.
- **Sections**, in this order: Needs you (the `attention` rows), Working,
  Review, Landed, Quota and Queue. The first three are open; Landed and Quota
  are folded. Each row shows its project, label, detail, task page and pull
  request.
- **Queue.** Each project's work queue, in the operator's order, then its
  ready tasks, from its `Queue` stream. A ready task the queue does not hold
  has `queue it` (`QueueAdd`). A queued entry has `unqueue` (`QueueRemove`) and
  `up` and `down` (`QueueMove` to one place either way). An epic takes no
  `queue it`, as an epic row takes no action.
- **Notifications.** Select **Enable notifications** to let the browser ask
  once for permission. Each connection starts with the first completed
  reading. Later readings alert for each new landing and when the idle fleet
  row first appears or its reason changes. The dashboard
  uses `alerts.notifications` and `alerts.sounds` from `options.json` beside
  `plugins.json`. Both default to true. Browser audio depends on permission
  to play sound on the page.
- **Row actions.** Each row shows a button for each action its `actions`
  lists. An action that takes only the key runs on a tap, except `release`
  and `close`, which show one button to send first, because a stray tap on a
  phone would return a task to the queue or close it. `complete`, `kill` and
  `intervene` open a form for what they take first. Each sends
  `TaskAction`. Each button's hover text is the action's `ACTION_HELP`
  sentence, and the confirm button or form repeats it, since a touch screen
  has no hover. The reply's refusal, if any, shows under the row; the row
  itself changes with the next reading.
- **Projects.** One line per project: how many placed tasks stand in each
  board column, whether the project is paused, and its tracker or pipeline
  problems.
- **Phones.** No sideways page scroll at 390 by 844; the action buttons move
  under the row text.

## Tests

No test runs `foreman serve`, so the trap in `AGENTS.md` ("Do not run `foreman
serve` to check that it starts") stays as it is.

- **Verbs**: the existing command tests, run on the moved functions.
- **Contract**: the handlers run with `RpcTest` against a temporary
  `XDG_CONFIG_HOME` and a temporary store, as `src/composite-command.test.ts`
  does. A fake `Fleet` answers dispatch and intervene. A test fills the
  readings ref with fixed readings.
- **Origin**: a WebSocket upgrade with a foreign `Origin`, and a request with a
  foreign `Host`, each get 403.
- **Page**: vitest Browser Mode with the Playwright provider
  (`@vitest/browser-playwright`) and headless Chromium. The package's vitest
  config has two projects: `unit`, which runs on Bun, and `browser`, which
  renders the page's React views in Chromium. A browser command runs on Bun
  and the page calls it with its own `location.origin`. It starts the UI server
  with the fixtures above in a child process on a free port, trusting that one
  origin, and returns the port. The child process is stopped the way serve
  stops, so a disconnect test drops the page's real socket. The tests list the
  projects, drive the dashboard's controls and row actions, and check the
  reconnect. These tests run in the gate. A missing Chromium fails the gate. It does not skip the
  tests.
- **Runner**: every test in the package runs with `bunx --bun vitest run` on
  `@effect/vitest`. On Node, vitest's workers cannot load `bun:` modules.
  `scripts/worktree-setup` installs the headless Chromium build that the
  pinned Playwright names. The browser cache is shared by every project on the
  machine, and another project's Playwright can replace that build. The gate
  itself does not download a browser.
- **A look by an agent**: `bun run dev` in `packages/foreman-ui` starts the
  same Layer with the same fixtures and prints its URL. An agent opens it with
  its browser tool. The operator is not needed to test the page.

`packages/foreman-ui/package.json` has its own `format:check`, `lint`,
`typecheck` and `test` scripts, so the root `bun run test` runs them.

## What it replaces, and conflicts

Each rule below is changed by this record. The record wins in each case.

| Rule                                                                                                                        | Where it stands                                                  | Change                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The pipeline editor moves to a herdr-app mod pane; herdr-web's pipeline page becomes read-only (Nov 2)                      | the pane-editor epic's description                               | The editor is built in the page. A note on that epic says so; the old text stays above it. Reversed (Dec 8): the editors return as herdr-app mods.                                                                                                                                            |
| "UI library: foldkit"                                                                                                       | the web UI epic's description                                    | React 19 with dragology. dragology left with the editor (Dec 8).                                                                                                                                                                                                                              |
| The pane is the front end. It reads `state.json` and runs `foreman` commands, "because a mod cannot load foreman's modules" | `docs/design/front-ends.md`                                      | The page imports foreman's modules and calls verbs through the contract. The section is rewritten when the page's first view lands. Until then it describes the frozen pane, which is still true.                                                                                             |
| Each reading is written to `state.json`, which the pane reads                                                               | `src/serve.ts`, its doc comment                                  | Still true. Readings also reach the page through the `Readings` stream.                                                                                                                                                                                                                       |
| Do not run `foreman serve` to check that it starts                                                                          | `AGENTS.md`, Traps                                               | No change: the tests start the UI server Layer, never serve.                                                                                                                                                                                                                                  |
| Durable state beyond the policy, pipelines, drafts and instructions files is a wall                                         | `docs/design/state.md`                                           | No conflict: the port is an environment setting, and the page stores nothing.                                                                                                                                                                                                                 |
| `effect` and `@effect/platform-bun` are pinned to 4.1.0                                                                     | `packages/*/package.json`                                        | Every `effect` and `@effect/*` runtime package is pinned to 4.2.0, matching `@effect/atom-react`.                                                                                                                                                                                             |
| An `Origin` other than `http://127.0.0.1:<port>` or `http://localhost:<port>` is refused                                    | this record, before vitest Browser Mode                          | The Layer takes the trusted page origin as an input; serve passes its own address.                                                                                                                                                                                                            |
| The server answers only requests that name `127.0.0.1:<port>` or `localhost:<port>`                                         | this record, before `FOREMAN_UI_HOSTS`                           | The gate also admits each name in `FOREMAN_UI_HOSTS`, from its https origin, so a phone reaches the page through `tailscale serve`. The listen address stays `127.0.0.1`.                                                                                                                     |
| The Playwright version matches the Chromium that is installed, so the gate does not download a browser                      | this record, Tests, Runner                                       | `scripts/worktree-setup` installs the Chromium build the pinned Playwright names; the gate still downloads nothing.                                                                                                                                                                           |
| The pane is frozen until the operator decides which features move to the page                                               | `docs/design/front-ends.md`; this record's opening               | Decided (2026-11-13): every pane feature moves to the page, and the pane and `prog web` are removed once it has.                                                                                                                                                                              |
| Every pane feature moves to the web page, and the pane is removed (2026-11-13)                                              | `docs/design/front-ends.md`; this record's opening, before Dec 8 | Reversed (2026-12-08): herdr-app is the operator's screen. The factory floor is a mod over the contract, the web page is cut to the status page, the editors return as mods, and the Foreman pane gets its Pipeline view back. `foreman open` is removed: the project page it opened is gone. |
| The UI server's services have no Dispatcher, because a second dispatcher would race the supervised one                      | `src/host.ts`, `uiServices` doc comment                          | Still no long-lived one. A row action builds a one-shot Dispatcher per call, as the CLI does in its own process. The comment says so now.                                                                                                                                                     |
| `/` lists the projects in the readings                                                                                      | this record, The page                                            | `/` is the dashboard.                                                                                                                                                                                                                                                                         |
| The server sends the page only at `/`, `/metrics` and under `/p/`                                                           | this record, The page                                            | It sends the page at every path that names no file. The page has no router since Dec 8, so every such path shows the dashboard.                                                                                                                                                               |
| The page tests are plain Playwright                                                                                         | this record, before vitest Browser Mode                          | vitest Browser Mode with the Playwright provider, in the same vitest run as the unit tests.                                                                                                                                                                                                   |
| Tests use `bun:test`                                                                                                        | every package's `test:unit` script                               | foreman, tasks, foreman-plugins and foreman-ui use `@effect/vitest` on Bun.                                                                                                                                                                                                                   |

## Checks

- With serve's dispatcher failing on purpose in a test, the readings ref
  receives the failure, and a connected `Readings` client receives it without
  a reconnect.
- A `PipelineEdit` sent through the contract and the same change sent through
  `foreman pipeline edit` leave the same drafts file.
- A bundle of the page has no `node:` or `bun:` import.
- An upgrade from `Origin: http://example.com` is refused.
- With `FOREMAN_UI_HOSTS=box.tailnet.ts.net`, a request with that `Host` and
  `Origin: https://box.tailnet.ts.net` is admitted, and one with `Host:
evil.example` from its own origin is refused.
- `foreman pipeline graph <project> --json` with no `--status` prints what it
  printed before `statuses` existed.
- The `Hud` stream sends the fleet's state at once, sends nothing for an
  equal reading, and sends again when the dispatcher's state changes.
- The `Events` stream replays the newest 50 events at once, then sends every
  later one once, however many a reading wrote, over the contract and the
  WebSocket; a later client's replay matches what the first was sent.
- The `Factory` stream sends a new connection the floor the reading alone
  draws at once, then the full factory of each reading, computed once per
  reading for every client (`scripts/first-reading.ts` measures the wait);
  a task that waits for an unfinished task in another project stands in its
  project's `blocked` lane with that blocker in `waitsFor`.
