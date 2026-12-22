---
name: foreman-plugins
description: Write a plugin that shows a panel of foreman, or changes one, and read why it did not load. Use when asked to add or change a foreman panel, its actions, or what the top bar, the needs-you list or the task panel shows.
---

# Writing a foreman plugin

A plugin is a TypeScript file. A program built on trellis (a plugin kernel) runs
it and shows its panels: the operator's window, not `foreman serve`. You save the
file, and the open window shows the change. Restart nothing and reload no page.

trellis's own README and `docs/design/kernel.md` describe the kernel, the panels
and the palette. This page holds what foreman adds.

## The loop

1. To change a panel, edit it in `packages/foreman-plugins/plugins/<name>/`, or
   the module it imports. The program watches every file the plugin imports.
2. To add one, write `plugins/<name>/index.ts`, and have the operator name it in
   the program's configuration, with its absolute path. The plugin's `id` is the
   name there.
3. Look at the window. If the edit did not take, the old version is still up, and
   the program's log has a line `plugin '<id>' did not load: ...` or
   `plugin '<id>' failed to activate`.
4. A plugin that shows nothing and logs nothing waits for a service: check that
   the plugin that provides it is in the configuration (below).

## A panel fed by foreman

```ts
import { Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { definePlugin } from "trellis";
import { component, panel, Panels } from "trellis/panels";
import { Factory } from "../../src/foreman-client.ts";

const Message = UiSchema.TaggedEnum({ Read: { count: Schema.Int } });

const Projects = (factory: Stream.Stream<FactoryView>) =>
  component({
    name: "Projects",
    props: Schema.Struct({}),
    model: Schema.Struct({ count: Schema.Int }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ count: 0 }),
    update: ($, message) => Message.match(message, { Read: ({ count }) => $.evolve({ count }) }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        Stream.map(factory, (view) => Message.Read({ count: view.boxes.length })),
      ),
    ],
    view: (h, model) => h.text(`${model.count} projects`),
  });

export default definePlugin({
  id: "projects",
  inject: { factory: Factory, panels: Panels },
  activate: ({ factory, panels }) =>
    panels.add(panel({ name: "count", slot: "left", title: "Projects" }, Projects(factory))),
});
```

- `slot` is `top`, `bottom`, `left`, `right`, `float` or `overlay`. Add
  `onDemand: true` for a panel the operator opens when it is wanted, and
  `chord: "alt+p"` for its key. The page keeps what is open; the plugin does not.
- `activate` must end soon, and plugins start one at a time. Fork long work into
  the plugin's scope, or run a slow command when its answer is first wanted.
- A panel's state starts afresh when its plugin reloads, and each open page has
  its own. State that pages share belongs in a service.
- Draw a meter, status mark, chip or list row with the vocabulary's `meter`,
  `dot`, `chip` and `line`, never with `shapes`. Name colour roles (`ok`,
  `warning`, `danger`, `muted`, `status_working`; in a drawing also `series_1` to
  `series_6`), never colours.

## foreman's services

| Service                                                  | Import from             | Plugin that provides it |
| -------------------------------------------------------- | ----------------------- | ----------------------- |
| `Factory`: the live reading of the floor                 | `src/foreman-client.ts` | `foreman-client`        |
| `TaskGraphs`, `FleetEvents`, `FleetPolicy`, `Production` | `src/foreman-client.ts` | `foreman-client`        |
| `TaskActions`, `Fleet`: the operator's verbs             | `src/foreman-client.ts` | `foreman-client`        |
| `Tracker`: tasks, edits, status moves, dispatch          | `src/boards.ts`         | `foreman-tracker`       |
| `LadderEditor`: the ladder and the reviewers             | `src/boards.ts`         | `foreman-ladder`        |
| `Selection`: the selected project or task                | `src/selection.ts`      | `selection`             |
| `Waiting`: the terminals that need the operator          | `src/attention.ts`      | `waiting`               |
| `Offers`: actions on the selection                       | `src/offers.ts`         | `command-card`          |

- `foreman-client`'s services go away while serve is down, and the plugins that
  use them stop and start again by themselves.
- A panel shows facts. Put an action on a task or a project in `Offers`: a
  function that answers the actions for one selection. The command card draws
  them. Read `plugins/power/index.ts`.
- A click that picks something runs `selectOn(selection)`. A click that opens a
  terminal runs `ShowTerminal` from `trellis/panels`.
- A dispatch through `Tracker` is the operator's override and ignores a pause.
  `hold(task)` says which pause, so ask for a second click first.
- To add rows to the program's search box, inject `Palette` from
  `trellis/palette`. Read `plugins/foreman-palette/index.ts`.

## Testing one

`src/panel-fixture.ts` draws a component with no page: `drawn(component)` answers
its texts, its elements, and a click on a button. `src/serve-fixture.ts` stands in
for serve. Run `bun run test` in `packages/foreman-plugins`.

## Limits

- A plugin has full trust: it can call every foreman verb, including policy
  changes. Write only what the operator asked for.
- What a plugin adds to the window goes when it stops. What it changed in foreman
  (a task filed, a policy change) stays.
- A plugin runs in the program that shows the operator's terminals. One that
  blocks stops them too.
