---
name: foreman-plugins
description: Write a foreman plugin and its view, drop it in the development folder, and read why it did not load. Use when asked to add or change a plugin view in foreman's web Factory page or herdr-app front end.
---

# Writing a foreman plugin

A plugin is a TypeScript module. The plugin host (`foreman-plugins`) loads it
and streams its views to connected front-end clients (currently the Factory web
page's `#floor` HUD in `packages/foreman-ui`; `packages/foreman-herdr` does not
connect to the plugin host yet). You write the file, and the operator sees the
view within a second or two. You do not restart anything.

## The loop

1. Write `$XDG_CONFIG_HOME/foreman/plugins/<name>/index.ts` (default
   `~/.config/foreman/plugins/<name>/index.ts`), or a single
   `<name>.ts` beside the folders. The plugin's `id` must equal `<name>`.
2. The host sees the change, copies the plugin to a folder of its own, imports
   it, and starts it beside the running copy. The new copy replaces the old
   one only once it started.
3. Run `foreman plugins status --json`. One row per plugin:
   - `generation`: the running copy, counted from 0. Null if no copy ever loaded.
   - `phase`: `active`, `waiting` (a service it needs has no provider),
     `starting` or `failed`.
   - `waitingFor`: while `waiting`, each service it injects that nobody
     provides, with the loaded plugin that declares it (`provider`), or null
     when no loaded plugin does: add that plugin to `plugins.json`.
   - `error`: why the running copy failed to start.
   - `loadError`: why your newest edit did not take. The old copy keeps
     running and its view stays up. It is null once an edit takes.
4. Fix the file and save. Repeat until `loadError` is null and `phase` is `active`.

Import everything from the host, never from a path on disk:

```ts
import { Schema } from "effect";
import * as UiSchema from "effect/ui/UiSchema";
import { component, definePlugin, viewOf } from "foreman-plugins/plugin";
```

A plugin folder can hold more files; import them by relative path. It cannot
import outside its own folder. `effect`, `foreman` and `foreman-plugins` are
the host's own copies; do not install your own.

## A plugin

```ts
export default definePlugin({
  id: "hello",
  activate: (context) => context.view(viewOf("hello", "hud.left", "Hello", Hello)),
});
```

- `activate` runs in the plugin's scope. Anything you add to that scope
  (a finalizer, a forked fiber, a view) is undone when the plugin stops or is
  replaced. Do long-running work in a fiber forked into that scope.
- `inject: { factory: Factory }` names services the plugin needs. It activates
  when each has a provider, stops when one goes away, and gets the values as
  the second argument of `activate`. `Factory` (import it from the host) is
  foreman's live factory reading, a `Stream<FactoryView>`. The plugin
  `foreman-client` provides it, and the operator's `plugins.json` must list that.
- `context.command({ id, title, run })` offers an action by name to the command
  palette (Ctrl+K); `run` is an Effect that answers `Option<CanvasCommand>`, a
  protocol Command for the client that ran it (for example `Attach`).
  It reverts when the plugin stops. `plugins/open-terminal/index.ts` offers some.
- `provide: [Key]` declares services the plugin offers to others; make a key
  with `pluginService<T>("<plugin>/<Name>")` and call `context.provide`.
- A plugin that fails to start stays `failed` with its error until its files change.

## A view

A view is an `effect/ui` component, in the foreman vocabulary:

```ts
const Msg = UiSchema.TaggedEnum({ Clicked: {} });

const Hello = component({
  name: "Hello",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Msg,
  events: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.stack(h.text("hello"), h.button().on("click", Msg.Clicked()).children("go")).gap(4),
});
```

- The tags, each with a Schema per prop and per event payload:
  - `stack` and `row`: containers; children are elements. Prop: `.gap(n)`.
  - `panel`: a titled section: its heading in the title type above its children. The view it stands in is already the HUD's panel, so it draws no frame of its own. Props: `.title(s)`, `.gap(n)`.
  - `text`: holds text; `.role(r)` colours it. `button`: holds text; emits
    `click`; prop `disabled`.
  - `input`: one line of text. Props: `.value(s)`, `.placeholder(s)`,
    `.disabled(b)`. Events: `change` and `submit`, each with `{ value }`. Keep
    the Model's text and `.value(...)` in step: the renderer leaves what the
    operator typed alone while the prop equals it.
  - `textarea`: several lines of text; the props of `input`. Event: `change`
    with `{ value }`; Enter adds a line.
  - `select`: a drop-down. Props: `.options(strings)`, `.selected(index | null)`,
    `.disabled(b)`. Event: `select` with `{ index }`.
  - `list`: rows of labels. Props: `.items(strings)`, `.selected(index | null)`.
    Event: `select` with `{ index }`.
  - `terminal`: the card of an hc terminal. Prop: `.address(s)`. On the Factory
    web page it renders an xterm.js card fed by `/term` for that address.
  - `shapes`: a drawing. Props: `.size(width, height)` (its own units, which
    are also its size on screen) and `.shapes([...])`, each shape
    `{ _tag: "Rect", x, y, w, h, fill?, stroke? }`,
    `{ _tag: "Polyline", points: [[x, y], ...], stroke, width? }` or
    `{ _tag: "Text", x, y, text, fill, size?, align? }` (`x`, `y` are the top of
    the text's box; `align` is `left`, `center` or `right`). `fill` and `stroke`
    are colour roles of the client theme (`plate`, `muted`, `text_bright`,
    `red`, ...). Event: `press` with `{ x, y }`, the mouse position in the
    drawing's units.
  - `badge`: a figure for a terminal's card, drawn as nothing in the view.
    Props: `.address(s)`, `.text(s)`, `.role(colourRole)` and `.tip(lines)`.
    The web renderer currently mounts a hidden element and does not place it on
    the terminal card yet. Read `plugins/power/index.ts`.
  - The HUD's widgets. Use them for every meter, status mark, chip and list
    row; never draw one with `shapes`. Name parts and colour roles; the client
    picks sizes, faces and colours.
    - `meter`: how full something is. Props: `.label(s)` (above the track),
      `.value(fraction | null)` (0 to 1; null when it cannot be read, and
      `.figure` says why), `.figure(s)` (beside the track, in the figures'
      face), `.role(statusRole)` (the fill; leave it out for the client's
      default role), `.wide(true)` (the larger track, for the one meter a bar
      leads with), `.tip(lines)`.
    - `chip`: holds a short word, framed; `.role(r)` colours its frame and
      text, `.tip(lines)`.
    - `dot`: a status as a coloured dot. Props: `.role(r)`, `.tip(lines)`.
    - `line`: one row of a list, on one line. Props: `.mark(statusRole)` (a
      leading dot), `.lead(s)` (a time or count, muted), `.word(s, role)` (a
      verb or project in a colour role), `.text(s)` (the subject, cut with an
      ellipsis), `.detail(s)` (muted, such as an id), `.figure(s)` (at the
      right end, such as an age), `.tip(lines)`. Event: `click`. An empty part
      is left out.
  - `key`: a key binding, drawn as nothing. Prop: `.chord("ctrl+k")` (lower
    case; modifiers in the order `ctrl`, `alt`, `shift`, `meta`, then a letter,
    a digit, `f1`..`f12`, `escape`, `enter`, `tab`, `space`, `slash`, `up`,
    `down`, `left` or `right`). Event: `press`. On the Factory web page it
    listens on `document` and does not fire while focus is inside a terminal
    card.
  - `input` and `textarea` also take `.autofocus(true)`: the renderer sets the
    element's `autofocus` attribute when it appears.
    The input, textarea, select, list, terminal, shapes, key, badge, meter, dot and line elements have no children. A prop or an event
    the tag does not declare is refused, so a typo shows at once.
- `viewOf(name, slot, title, component, close?)` shows it. The client draws
  `title` in the panel header. With `close` (an `Effect<void>` that sets the
  plugin's own open state) the header also has a × that runs it; a panel then
  has no Close button of its own, and `viewFor` takes `close` the same way.
  Slots: `hud.left`, `hud.right`, `hud.top`, `hud.bottom`, `hud.float`,
  `hud.overlay` (and `world.project:<name>` in the protocol). On the Factory
  web page today, every view mounts as a panel in the `.hud` column with
  `data-slot` set; docked edges, draggable floats and world-pinned placement are
  not implemented in `packages/foreman-ui` yet. The host mounts the view once
  per connected client; each client has its own Model. State clients share
  belongs in a service.
- A reload mounts the view again with a fresh Model.
- Protocol Commands (retained in `PluginContract`, sent from `update` as
  `$.run(Command.make({...}))`; neither remaining client implements `Command`
  handling yet, and `packages/foreman-ui/src/plugin/hud.ts` ignores `Command`
  frames):
  - `PanTo({ project })`, `PanToTask({ project, id })`, `PanToPoint({ x, y })`:
    intended to navigate a floor view to a project, task or world point.
  - `FocusTerminal({ address })`, `Attach({ address })`: intended to navigate to
    a terminal card (and, for `FocusTerminal`, give it keyboard focus).
  - `Select({ selection })`: intended to set or clear the client's selection
    (`{ _tag: "Card", address }`, `{ _tag: "Task", id, project }`,
    `{ _tag: "Project", name }`, or `null`).
  - `RunAction({ name, selection })`: intended to run a client keymap action by
    name.
- `viewFor(name, slot, title, (canvas) => component)` makes a per-client
  component with access to the client's protocol state streams:
  - `canvas.selection` (`Stream<Option<Selectable>>`),
  - `canvas.focus` (`Stream<Option<string>>`),
  - `canvas.floor` (`Stream<{ projects, cards }>`),
  - `canvas.camera` (`Stream<Option<{ view, zoom }>>`),
  - `canvas.room` (`Stream<Option<{ w, h }>>`),
  - `canvas.actions` (`Stream<ReadonlyArray<CanvasAction>>`).
    The host maintains these streams per connection, and tests exercise them, but
    neither remaining client sends `Focus`, `Selection`, `Floor`, `Camera`,
    `Room` or `Actions` RPCs yet; on the Factory web page they stay empty /
    `Option.none()`. Do not rely on them for behaviour that must work in
    `packages/foreman-ui` today without implementing the client side too.
    Read `plugins/task-detail/index.ts` and `plugins/minimap/index.ts` for
    examples using them. `button` takes `.disabled(boolean)`, and `.keys("p")`
    marks it as a command cell (`data-keys` in the web renderer); a `flow` of
    cells wraps as a grid.
- `Tracker` (import it from the host; the plugin `foreman-tracker` provides it) is
  foreman's task board: tasks, `supports(project)` (the fields and moves the project's
  tracker can make), create, edit, status moves and dispatch. A dispatch is
  the operator's override and ignores fleet and project pauses; `hold(task)` says
  what pause it would override, so ask the operator to confirm first. Read
  `plugins/tasks/index.ts` for a view over it.
- Read `plugins/needs-you/index.ts` in the foreman-plugins package for a view
  fed by a service.

## Keeping a plugin

A plugin worth keeping goes through the normal pipeline into
`packages/foreman-plugins/plugins/<name>/index.ts`. The operator names the kept
plugins to load in `$XDG_CONFIG_HOME/foreman/plugins.json`:
`{ "plugins": ["foreman-client", "needs-you"] }`. A host with no such file
loads the default HUD set (`DEFAULT_PLUGINS` in `src/configured.ts`); the
development folder loads regardless.

## Limits

- A plugin has full trust: it can call every foreman verb, including policy
  changes. Write only what the operator asked for.
- Services and views are reverted on reload, but what a plugin changed in
  foreman (a task filed, a policy change) is not.
- The host listens on `127.0.0.1:7342`. `foreman plugins status --port <n>`
  asks a host on another port. Never start a second host on 7342.
