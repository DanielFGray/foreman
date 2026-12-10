/**
 * dashboard: every project, one card each, in slot `hud.left`. It is the
 * factory floor the herdr mod draws, in one panel: a status light per project,
 * its task count, and a belt of its steps with the tasks at each.
 *
 * It reads foreman's factory reading (the `Factory` service), so it is active
 * only while the plugin host is connected to `foreman serve`.
 *
 * A click on a project flies the camera to it (`PanTo`), as the herdr floor's
 * card does. The rules that make the card are in `./card.ts`, the same ones
 * the herdr floor uses (herdr/factory/card.js).
 */
import { Effect, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanTo, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { type Card, cardOf, summaryOf } from "./card.ts";

/** The card of a project, as the panel shows it. */
export const ProjectCard = Schema.Struct({
  project: Schema.String,
  light: Schema.String,
  text: Schema.String,
});
export type ProjectCard = typeof ProjectCard.Type;

/**
 * The cards of every project in a reading, in foreman's order. A project with
 * no tasks is left out: the floor draws an idle project as a tile, and the
 * dashboard is about the work.
 */
export const cardsOf = (view: FactoryView): ReadonlyArray<ProjectCard> =>
  view.boxes
    .map((box) => {
      const card: Card = cardOf(box, null);
      return {
        project: card.project,
        light: card.light,
        text: summaryOf(card),
      };
    })
    .filter((card) => card.project.length > 0);

const Message = UiSchema.TaggedEnum({
  Updated: { cards: Schema.Array(ProjectCard) },
  Clicked: { project: Schema.String },
});

/** The panel of the cards, fed by `factory`. */
export const Dashboard = (factory: Stream.Stream<FactoryView>) =>
  component({
    name: "Dashboard",
    props: Schema.Struct({}),
    model: Schema.Struct({ cards: Schema.Array(ProjectCard) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ cards: [] }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ cards }) => ({ cards }),
        Clicked: ({ project }) => $.run(PanTo.make({ project })),
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        factory.pipe(
          Stream.map((view) => Message.Updated({ cards: cardsOf(view) })),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .stack(
          h.text(`projects: ${model.cards.length}`),
          model.cards.map((card) =>
            h
              .button()
              .on("click", Message.Clicked({ project: card.project }))
              .children(`${card.light} · ${card.project}: ${card.text}`),
          ),
        )
        .gap(4),
  });

export default definePlugin({
  id: "dashboard",
  inject: { factory: Factory },
  activate: (context, { factory }) =>
    context.view(viewOf("dashboard", "hud.left", Dashboard(factory))).pipe(Effect.asVoid),
});
