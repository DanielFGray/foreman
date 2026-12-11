/**
 * needs-you: the list of what foreman needs the operator for, in slot
 * `hud.left`, above the lists. It reads foreman's factory reading (the `Factory` service), so
 * it is active only while the plugin host is connected to `foreman serve`.
 *
 * One row per item, as a button that flies the camera to the item's project.
 * An item that names no project (the dispatcher stopped, the policy file is
 * unreadable) is a plain row with no click.
 */
import { Effect, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryAlert, FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanTo, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";

export const Item = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  text: Schema.String,
});
export type Item = typeof Item.Type;

/** What needs the operator: foreman's alerts, which are its decisions and asks. */
export const needsYou = (view: FactoryView): ReadonlyArray<Item> =>
  view.alerts.map((alert: FactoryAlert) => ({ project: alert.project, text: alert.text }));

const Message = UiSchema.TaggedEnum({
  Updated: { items: Schema.Array(Item) },
  Clicked: { project: Schema.String },
});

/** The view of the list, fed by `factory`. */
export const NeedsYouList = (factory: Stream.Stream<FactoryView>) =>
  component({
    name: "NeedsYou",
    props: Schema.Struct({}),
    model: Schema.Struct({ items: Schema.Array(Item) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ items: [] }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ items }) => ({ items }),
        Clicked: ({ project }) => $.run(PanTo.make({ project })),
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        factory.pipe(
          Stream.map((view) => Message.Updated({ items: needsYou(view) })),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .stack(
          h.text(`needs you: ${model.items.length}`),
          model.items.map((item) =>
            item.project === null
              ? h.text(item.text)
              : h
                  .button()
                  .on("click", Message.Clicked({ project: item.project }))
                  .children(`${item.project}: ${item.text}`),
          ),
        )
        .gap(4),
  });

export default definePlugin({
  id: "needs-you",
  inject: { factory: Factory },
  activate: (context, { factory }) =>
    context.view(viewOf("list", "hud.left", NeedsYouList(factory))).pipe(Effect.asVoid),
});
