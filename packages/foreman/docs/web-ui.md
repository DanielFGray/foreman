# The web UI

The **web UI** is the operator's page for foreman in a web browser.
`foreman serve` serves it, on this machine only. It shows the queue, the fleet,
the ladder and each project's pipeline, and it edits pipelines, drafts,
composites, the policy and the ladder. herdr-web is a separate project, and this
record does not change it.

The page replaces the herdr-app Foreman pane (`herdr/foreman/`) and `prog web`.
Every pane feature moves to the page: the dashboard, the Tasks board with its
row actions, the fleet controls, the Models view, simulate and the fleet
preview. The pane is removed once the page does all of that. Until then the
pane gets no new features and no fixes, except that its Pipeline tab opens the
page (`foreman open <project>`), and it reads `state.json` as it does now.

## Terms

- **page**: the browser program in `packages/foreman-ui`.
- **UI server**: the HTTP and WebSocket server inside `foreman serve` that
  serves the page and answers its calls.
- **contract**: the `RpcGroup` that the page and the UI server share. Each
  procedure has Schemas for its payload, its success and its failure, so the
  contract is both the list of routes and the definition of every message.
- **verb**: one thing the operator can do, such as `PipelineEdit`,
  `PolicyGrant` or `Approve`. Each verb is one plain Effect function in foreman.
  The CLI command and the contract's handler both call it.
- **readings**: the dispatcher's published state, the `Published` value that
  `state.json` holds (`src/published.ts`).

## Libraries

- **The page is React 19 with dragology.** dragology
  (https://declarative-dragging.github.io/) does declarative dragging on SVG.
  For a drag, the page lists the states the drop can give, and dragology
  previews the closest, snaps to it, and animates the move. dragology needs
  React. Every drag view of the pane (the Tasks board, the Models board, the
  pipeline editor) uses declarative dragging, so React is the page's one view
  library. foldkit was the first choice, and herdr-web uses it. foldkit could
  hold dragology only through its `Mount` seam, which would put the pipeline
  editor, the main part of the page, in a second framework with its own state.
- **dragology is pinned to 0.2.0 exactly.** It has no documentation besides
  its demos and `docs/AGENTS.md` in its package, and its API can change in any
  release. An upgrade is its own task.
- **TanStack Router routes the page.** `@tanstack/react-router`, pinned
  exactly, with code-based routes in `src/App.tsx` and no loaders: AtomRpc is
  the one data path. A link moves to the next page inside the one page load,
  so the WebSocket, its atoms and the browser history stay. A route's view
  state is its search params. The query is flat strings with lists joined by
  commas, by the page's own `parseSearch` and `stringifySearch`, so a link
  stays readable and a typed "123" stays text; each route decodes its own keys.
  The other TanStack libraries add nothing yet: Query would be a second data
  path beside AtomRpc, Form and Table have no form or table big enough to pay
  for them (look again at the project board and the Models view), and Store,
  Virtual and Pacer duplicate atoms or answer no problem the page has.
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
  - `Readings`: each new `Published` value.
  - `Pipeline { project }`: what `foreman pipeline show --json` prints for the
    project, sent again when the pipelines file, the drafts file or the
    instructions folder changes.
  - `Queue { project }`: what `foreman queue --json` prints, sent again with
    each reading.
- **Verbs**, which reply once. The first set is what the pane runs today
  (`rg 'foreman\(' herdr/foreman`):
  - pipeline: show, edit, save, discard, instructions, prompt, trace,
    simulate, graph;
  - composite: show, edit, save, discard, prompt;
  - policy: set, grant, revoke, slots, pause and resume;
  - ladder: list, add, move, level, enable, disable, thinking;
  - reviewers: add, remove, thinking;
  - tasks: show and dispatch, and `TaskAction`, one verb for every row action
    in `ACTIONS_LIST` (`src/view-names.ts`). Its payload is the row key and a
    `RowAction`: `complete` takes a reason, `kill` an optional reason,
    `intervene` how to resume and an optional rung, and the others nothing.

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
a WebSocket route (`RpcServer.layerProtocolWebsocket`, JSON serialization), and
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

## The page

- **One project per URL**: `/p/<project>`, and its task graph at
  `/p/<project>/graph`. `/` is the dashboard; see "The dashboard" below.
  `/metrics` is the metrics page and `/models` the Models page; see their
  sections below. The server sends a built asset at its path, the page at
  every other path whose last segment names no file, and a 404 for a missing
  file. The page's router shows "No page at this address", with a link to
  the dashboard, at a path it has no route for. The page has no other state of its own besides what the operator is
  in the middle of (a drag, an open inspector).
- **Pipeline editor first.** The page begins with the pipeline editor, the
  reason for the move. It follows the prototype's wires view (branch
  `prototype/stack-or-wires`): the stored form is the graph, a block's position
  is part of the operator's drawing, and a wire is dragged from an exit dot to
  a block. Each drag lists the drawings its drop can give, as `PipelineChange`
  values. The page checks each one with `problemsOf`
  on the expansion, in the browser, and colours the preview green when it has no
  problem and amber with the count when it has some. On drop the page sends
  that change through `PipelineEdit`. The project's request queue keeps the
  newest view the server sent, a `Pipeline` stream frame or an edit's answer,
  and the page draws the edits not yet answered replayed over it. The queue
  sends those requests one at a time, in the order the operator asked for
  them, so the replay matches what the server applies, and a refused edit
  drops the edits after it. While requests wait, only their answers change the
  kept view: a stream frame may already hold an edit still in flight, and
  replaying that edit over it would apply it twice. An editor that mounts while
  requests wait draws the same kept view. With no request waiting and no
  editor open, the queue keeps no view, so a later visit waits for a fresh
  stream frame instead of drawing a stale one. When the queue drains, the page starts a
  fresh `Pipeline` subscription. Its initial read happens after all the queued
  answers, so delayed frames from the earlier subscription cannot replace it.
  The subscription follows subsequent changes made by other writers. File-watch
  events can combine several writes; the page does not wait for a frame whose
  contents match an earlier answer.
  The toolbar's Save and Discard join that same queue: each waits for every edit
  already dropped, so Save writes a pipeline that holds all of them and a
  queued edit cannot recreate a discarded draft. The queue lives outside the
  editor, so a Save or Discard still reaches the server when the operator
  navigates away from the page. A refused edit drops the edits drawn over it
  and any Save behind them, because that save would write an incomplete set,
  but a Discard does not depend on the drops and still runs. While a Discard
  waits, the canvas offers no drop and the palette and inspector are disabled:
  the drawing a new edit would change is about to go. The checks use the
  composites and offers the `Pipeline` stream carries, the ones the server
  checks with. Save is disabled while the drawing has problems. A loose end is
  no problem (`docs/pipeline-engine.md`, "Loose ends"), and a warning (an
  outside block before a land that can still undo its report) is shown but
  does not disable Save.
- **Building a pipeline.** A project with no drawing shows an empty canvas,
  and the operator builds its pipeline from blocks. While the drawing has no
  blocks, the palette also offers Start from: pick checkout, worktree or direct
  and press Start, and the page sends `StartFrom`, which draws that standard
  pipeline into the draft to edit and save. The form above the canvas can place
  a named block instead: pick a kind (`PLACEABLE`), type an id, and press
  Place. It sends `Place`, and selects the new block.
- **Free-form drawing.** The tray under the drawing carries the kinds the
  drawing can take, and a chip is dragged into the drawing to place a block
  where it lands (`Place` with `at`). A block is dragged where the operator
  wants it (`Move`); a block dropped on the tray is removed (`Remove`). The
  drawing keeps open room below its content, so a block can be put lower than
  the rest; only a drop on the tray removes a block, and a chip dropped back
  on the tray places nothing. A block with no stored position is placed by the
  belt layout, so a file written before positions existed and a block an edit
  just added still draw. Positions live in the pipelines file beside the
  blocks, and saving writes them; routing is the graph alone, so a position
  changes no wire and no problem. A wire that runs back against the flow is
  dashed and has its own colour. The drag hint sits below the canvas, so
  showing it moves nothing under the pointer.
- **The rest of the block.** Every way out that ends at no block is drawn as a
  short stub with a handle (`BeltStub` in `src/pipeline-belt.ts`): a return to
  the queue, or a loose end, which a `WireView` with no `to` carries. The
  operator drags a handle to a block to wire it (`Rejoin`). A click on a block
  selects it, and the inspector below the canvas sends one change per control.
  Set sends `Configure`: a source's filter, a gate's step, an agent's role and
  model, a check's command, or a land's how and onto. A router lists its
  routes, with `AddRoute` and `RemoveRoute`. An agent or a check lists its
  exits, with `RenameExit`, `SetEmpty`, `ChargeExit`, `AddExit` and
  `RemoveExit`. Remove sends `Remove`. The steps, roles and landings come from
  the stream's `choices`. An agent's models are its role's pool (`ladder` or
  `reviewers`) and that role's seats in `offers`, and a new role resets the
  model to the pool. The selected block's outline is an SVG attribute, as the
  wire tones are: dragology blends one render into the next and cannot blend
  two class names.
- **The other views** follow, one slice each: the fleet defaults (each
  step's mode and the grants), the project board with a task detail shared by
  the board, the dashboard and the graph, simulate and the fleet preview, and
  the Models view. The task graph and the dashboard moved first.
- **Shared code.** The page imports the contract and foreman's pure modules
  (`problemsOf`, `expand`, `beltOf`, `layoutOf`, `PipelineChange`) directly, in
  place of the copies a mod needs. Schemas and pure rules live in `src/policy.ts`
  and `src/fleet.ts` with no I/O; readers and writers are `src/policy-file.ts`
  and path helpers in `src/paths.ts`. The page's build fails on any `node:`
  or `bun:` import, or on a browser polyfill warning.
- **Notifications.** A row that newly appears under Landed posts a browser
  notification, as the pane does. The page asks for the permission once.
- **Theme.** The page follows the browser's light or dark setting, with colour
  tokens in CSS.
- **Phones.** The page fits a phone's width with no sideways page scroll. The
  pipeline lays out `down` while the viewport is taller than it is wide, else
  `across`, as the pane does. The `Pipeline` stream and each `PipelineEdit`
  send the same flow, and each editor frame carries the flow it was laid out
  in. The canvas is as wide as its container, or as the drawing when the
  drawing is wider. dragology sets `touch-action: none` on its whole SVG; the
  page overrides it to `pan-x pan-y`, so a finger on the drawing scrolls, and
  keeps `none` on the exit handles, so a finger on a handle drags. A block and
  a tray chip are dragged with a mouse; a finger on either scrolls, and the
  form above the canvas places a block by name. On a touch
  screen the handles and the toolbar buttons are larger. A browser test at a
  390 by 844 viewport checks the width, the touch-action values and that a
  touch drag sends one `PipelineEdit` with `flow: "down"`. The other browser
  tests run at 1280 by 800.

## The dashboard

`/` shows the whole fleet on one page, in the order the operator acts on it
(`packages/foreman-ui/src/dashboard.ts` gives what it shows from one reading;
`dashboard.tsx` draws it). It reads only the `Readings` stream.

- **Header.** The dispatcher's state and the reading's age: `stale` once the
  reading is two minutes old, `no reading yet` before the first one, `failed`
  with the failure. Free memory and what the live agents hold. Pause or
  Resume (`PolicyPause`, `PolicyResume`) and the agent limit
  (`PolicySlots`). A reply shows at once; the next reading replaces it.
- **Sections**, in this order: Needs you (the `attention` rows), Working,
  Review, Landed and Quota. The first three are open; Landed and Quota are
  folded. Each row shows its project, label, detail, task page and pull
  request.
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
  board column, whether the project is paused, its tracker or pipeline
  problems, and links to its page and its graph.
- **Phones.** No sideways page scroll at 390 by 844; the action buttons move
  under the row text.

## The task graph

`/p/<project>/graph` draws a project's tasks and epics as one 2D graph. It
replaces two front ends: the pane's Graph mode (`herdr/foreman/tasks.js`) and
`prog web`, the Three.js graph of the retired `prog` tracker. It takes prog
web's epics that fold, its filters, its search and its detail panel, and the
pane's picked cards and send through.

- **Data.** `PipelineGraph { project, statuses }` is a verb, not a stream: the
  page asks once, again after each grant or revoke it sends, and again when
  the operator presses Refresh. `statuses` defaults to `open` and
  `in_progress`, which is what the pane reads. `foreman pipeline graph
  --status <s>` (repeatable) is the same field, so the pane's output does not
  change. The graph shows what the project's tracker lists: the GitHub and
  Linear adapters keep only unfinished issues, so `done` and `canceled` show
  nothing there.
- **Edges.** An edge joins two shown items. An edge whose blocker is `done` or
  `canceled` is resolved; the page draws it dashed. An item's `waitsFor` still
  names only its unfinished blockers, shown or not.
- **Placement is one function.** `placeGraph` in `src/pipeline-graph.ts` puts
  each item in a column one past its furthest shown blocker, and orders a
  column by priority, then epic, then id. `graphReport` calls it for the
  pane's `column` and `row`. The page calls it again on what it shows after it
  folds and filters, because a folded epic or a hidden item changes which
  nodes and edges there are. `placeGraph` reaches `columnsOf` through the
  `tasks` package's `./graph` export, and the page reads `TaskState` from its
  `./item` export, because the package root also exports the SQLite store.
- **Folding.** An epic is the head of its family: every shown item whose
  parent chain reaches it. A folded epic stands for its whole family. An edge
  from a member to an item outside the family is drawn from the epic, and the
  edges that join the same two drawn nodes merge into one, labelled with their
  count. Edges inside a folded family are not drawn; the detail panel counts
  them. Every epic is unfolded at first, so the graph starts as the pane draws
  it.
- **Filters and search.** A checkbox per status chooses `statuses`. The search
  box matches an item's id or title, case-insensitive. A match keeps its
  ancestors, drawn faded as context, and unfolds them, so every match is
  visible.
- **Picks and send through.** A tap on a card picks it or unpicks it. The
  toolbar's "send through" grants each picked item `grantSteps` with
  `PolicyGrant`, as the pane's drop does; an epic's grant covers every task
  under it. A card covered by a grant is marked. The detail panel's "revoke"
  sends `PolicyRevoke` for the grant's scope. With no `grantSteps` the toolbar
  says that every gated step is on, and it offers no send.
- **Detail panel.** The last picked card's id, title, type, status, priority,
  epic, grant, the items it waits for and the items that wait for it, each a
  link that picks that item. A task's description and runs come later, with a
  `TaskShow` verb over `taskShow`.
- **View state is in the URL.** The page reloads after each reconnect, and
  serve restarts after each commit. So the graph route's search params hold
  what the operator set: `status`, `q` (search), `fold` (folded epics) and
  `pick` (picked cards), each list joined with commas (`src/graph-url.ts`). A
  change replaces the history entry, so Back leaves the graph. The page stores
  nothing else.
- **Flow.** The graph runs across, left to right, in a landscape viewport and
  down in a portrait one, by the same rule as the pipeline editor. The SVG sits
  in a container that scrolls.

## The metrics page

`/metrics` charts the closed agent runs of a window: what they spent, which
models ran them, how long they took and how each rung ended. The dashboard's
header links to it. `foreman stats` writes a static report from the same
runs; the page is the live view of them.

- **Data.** `Metrics { days }` is a verb: the page asks once per window, and
  `days: null` reads all time. It answers one `MetricsRun` per closed agent run
  (`src/metrics.ts`), checks left out. The pure folds each card draws from are
  in the same module, which the page imports.
- **Coverage.** The harnesses report tokens, billed cost and active time for
  only some runs. Each card and total says how many runs it read, as "n of N
  runs". Billed cost is only what a harness reported: the page adds no
  list-price estimate to it.
- **Filters.** One row above the cards: the window (7, 30 or 90 days, or all)
  and who launched the runs (all, foreman or by hand; a run foreman launched
  has a rung). They are the route's `window` and `launcher` search params, a
  default left out. A change replaces the history entry.
- **Cards.** Totals (runs, tokens, billed cost, median run time); spend over
  time as a running total of tokens or billed cost; each model's share of runs,
  tokens or billed cost, the ten largest and the rest as one bar; run time,
  start to close or active, in bins that widen with the time, marked at the
  median and the 90th percentile; and per rung the runs that ended, with the
  part that failed (`stopped`, `vanished`, `walled`). A run launched by hand
  has no rung and no ending, so it is not in the last card.
- **Every chart has a table.** Each card switches between its chart and a
  table of the same values. A hover, a tap or keyboard focus on a mark shows
  its values.
- **Colours.** One blue for every mark and a red for the failed part, as
  `--viz-*` tokens in `styles.css`, each with a dark-mode value checked against
  the panel colour. Text stays in the text colours.

## The Models page

`/models` shows the ladder, the reviewers and the models available to either,
as one board, and changes them by moving cards. The dashboard's header links
to it. It replaces the pane's Models view; the rules are the pane's
(`src/models-board.ts`, which the page imports).

- **Rows.** One row per ladder level that holds an enabled rung, cheapest
  first, labelled by its place (Level 1 up); then Reviewers; then Available:
  every disabled rung, every registered model no rung and no reviewer runs,
  and the catalog's candidates, grouped by the provider each bills. A
  group shows the registry's own cards and folds the catalog's behind a count,
  because the catalog can offer hundreds.
- **Cards.** A rung shows its model, harness, thinking level and state, and
  how many of its slices landed. A reviewer shows its model, harness and
  thinking level. A model that runs in several harnesses is one card, with a
  button that shows the next harness; a drop adds the shown one. Name and
  model are fixed on the board: a rung's name is the identity its tasks
  record, and a new rung is named by its model's id, then `-2`, `-3`.
- **Drops.** A mouse drags a card onto a lit place. A tap, or Enter, picks a
  card and lights every place it can go; a tap or Enter on a lit place drops
  it there, and Escape puts it back. Touch does not drag, so a finger on a card
  still scrolls the page. The places: a level (join it), the gap before or
  after a level (a level of its own), Reviewers (a new reviewer of the card's
  model) and Available (disable a rung, remove a reviewer). A disabled rung
  is moved first and enabled last; a catalog candidate is registered first.
- **Thinking.** The thinking button on a rung or a reviewer steps its level:
  default, low, medium, high, default. A card's one button (thinking, or the
  next harness) sits in its top corner, so a tap on the card's middle picks
  it and changes nothing.
- **Data.** `Models` reads the board in one registry read. `ModelsCandidates`
  reads the catalog through the `ModelCatalog` service (`src/model-candidates.ts`),
  once per page: it reads the network and may fail while the registry answers,
  and the board drops a candidate the registry has. `ModelsWrite { write }`
  sends one `ModelWrite` through the verb `foreman ladder`, `foreman
  reviewers` or `foreman models` runs for it. The page sends a drop's writes
  one at a time, reads the board again after each, and stops at the first
  refusal, whose reason it shows. A write that breaks a ladder rule fails as
  `Refused`; a store that fails is a defect.
- **Phone.** Each row's label stands above its cards, and a card takes the
  row's width.

## Tests

No test runs `foreman serve`, so the trap in `AGENTS.md` ("Do not run `foreman
serve` to check that it starts") stays as it is.

- **Verbs**: the existing command tests, run on the moved functions.
- **Contract**: the handlers run with `RpcTest` against a temporary
  `XDG_CONFIG_HOME` and a temporary store, as `src/composite-command.test.ts`
  does. A fake `Fleet` answers dispatch, intervene and approve. A test fills the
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
  stops, so a disconnect test drops the page's real socket. The tests drive the views
  with real pointer events: a drag from an exit to a block gives the expected
  `PipelineEdit`, and an amber preview shows the problem count. One test
  builds the standard checkout pipeline on a project with no drawing with the
  palette, drags and the inspector alone (`CHECKOUT_BUILD` in
  `src/pipeline-fixture.ts`), and saves it. The Models tests drag a rung into
  a gap, tap a disabled rung onto a level, and read a refusal; they write the
  fixture ladder, so they run on a fixture server of their own. A test decodes the frames the page
  sends with the JSON codec of the RPC protocol, which writes an absent field
  as null. These tests run in the gate. A missing Chromium fails the gate. It does not skip the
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

| Rule | Where it stands | Change |
| --- | --- | --- |
| The pipeline editor moves to a herdr-app mod pane; herdr-web's pipeline page becomes read-only (Nov 2) | the pane-editor epic's description | The editor is built in the page. A note on that epic says so; the old text stays above it. |
| "UI library: foldkit" | the web UI epic's description | React 19 with dragology. |
| The pane is the front end. It reads `state.json` and runs `foreman` commands, "because a mod cannot load foreman's modules" | `AGENTS.md`, Front ends | The page imports foreman's modules and calls verbs through the contract. The section is rewritten when the page's first view lands. Until then it describes the frozen pane, which is still true. |
| Each reading is written to `state.json`, which the pane reads | `src/serve.ts`, its doc comment | Still true. Readings also reach the page through the `Readings` stream. |
| Do not run `foreman serve` to check that it starts | `AGENTS.md`, Traps | No change: the tests start the UI server Layer, never serve. |
| Durable state beyond the policy, pipelines, drafts and instructions files is a wall | `AGENTS.md`, "The world holds the work" | No conflict: the port is an environment setting, and the page stores nothing. |
| `effect` and `@effect/platform-bun` are pinned to 4.1.0 | `packages/*/package.json` | Every `effect` and `@effect/*` runtime package is pinned to 4.2.0, matching `@effect/atom-react`. |
| An `Origin` other than `http://127.0.0.1:<port>` or `http://localhost:<port>` is refused | this record, before vitest Browser Mode | The Layer takes the trusted page origin as an input; serve passes its own address. |
| The server answers only requests that name `127.0.0.1:<port>` or `localhost:<port>` | this record, before `FOREMAN_UI_HOSTS` | The gate also admits each name in `FOREMAN_UI_HOSTS`, from its https origin, so a phone reaches the page through `tailscale serve`. The listen address stays `127.0.0.1`. |
| The Playwright version matches the Chromium that is installed, so the gate does not download a browser | this record, Tests, Runner | `scripts/worktree-setup` installs the Chromium build the pinned Playwright names; the gate still downloads nothing. |
| The pane is frozen until the operator decides which features move to the page | `AGENTS.md`, Front ends; this record's opening | Decided (2026-11-13): every pane feature moves to the page, and the pane and `prog web` are removed once it has. The opening and Front ends say so now. |
| The UI server's services have no Dispatcher, because a second dispatcher would race the supervised one | `src/host.ts`, `uiServices` doc comment | Still no long-lived one. A row action builds a one-shot Dispatcher per call, as the CLI does in its own process. The comment says so now. |
| `/` lists the projects in the readings | this record, The page | `/` is the dashboard. |
| The server sends the page only at `/`, `/metrics` and under `/p/` | this record, The page | It sends the page at every path that names no file, so a new route needs no server change; the router answers an unknown one. |
| An unknown path falls back to the project list | `src/route.ts` (deleted) and its test | The router shows "No page at this address" with a link to the dashboard. |
| The page tests are plain Playwright | this record, before vitest Browser Mode | vitest Browser Mode with the Playwright provider, in the same vitest run as the unit tests. |
| Tests use `bun:test` | every package's `test:unit` script | `packages/foreman-ui` uses `@effect/vitest` on Bun. foreman and tasks move later, in their own task. |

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
- A drag in the editor that rejoins `branch.next` to `land-gate`, which skips
  review, shows an amber preview with one problem, and a drop sends exactly
  one `PipelineEdit`.
- With the server's answers held, two drops then Discard send both edits before
  the discard, and the drafts file stays empty; two drops then Save write a
  pipelines file that holds both edits. The toolbar action is still not sent
  while the second edit's answer is held. Both actions close the draft on the page.
- A Discard queued behind an edit the server refuses still runs, and a pending
  Discard refuses a new drop. A Save or Discard queued behind an in-flight edit
  still reaches the server after the editor unmounts. A remounted editor shows
  no draft after the queued Discard completes. An editor remounted while an
  edit's answer is held draws that edit once, so a later edit acts on the
  route it shows. While a Discard waits, a drag draws no candidate wire.
- An external discard made before the last edit answer arrives shows on the
  page even when all earlier stream frames stay held. Releasing those old
  frames cannot reopen the draft.
- On a project with no drawing, the palette, drags and the inspector send the
  changes of `CHECKOUT_BUILD` in order, and Save writes the standard checkout
  pipeline, all but its exit ids.
- A block dragged on the drawing sends one `Move` whose position the draft
  takes, the block draws at it, a block with no position stays where its belt
  put it, and Save writes the position to the pipelines file.
- A kind chip dragged from the tray into the drawing sends one `Place` with the
  block at the point it landed; a block dragged back to the tray sends one
  `Remove`.
- A wire dragged from an exit dot to a block on a positioned drawing still
  sends one `Rejoin`, and a wire that runs back against the flow is drawn in
  its own colour.
- `foreman pipeline graph <project> --json` with no `--status` prints what it
  printed before `statuses` existed.
- With an epic folded, an edge from one of its tasks to a task outside it is
  drawn from the epic, and the column of each drawn node is one past its
  furthest drawn blocker.
- A tap on a card and on "send through" sends one `PolicyGrant` with the
  project's `grantSteps`, and the card then shows its grant.
