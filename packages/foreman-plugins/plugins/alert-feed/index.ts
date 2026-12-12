/**
 * alert-feed: what happened in the fleet, newest first, in slot `hud.right`.
 * It reads the contract's `Events` stream (the `FleetEvents` service of
 * `foreman-client`): dispatches, decisions, returns, landings, parks and
 * walls. A row names the event and flies to its task's dot; answers live on
 * the command card.
 */
import { Effect, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FleetEvent } from "foreman/fleet-events";
import { FleetEvents } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanToTask, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";

/** How many of the newest events the feed keeps. */
export const FEED_LENGTH = 20;

/** `events` with `event` added: newest first, one row per id, at most `FEED_LENGTH`. */
export const withEvent = (
  events: ReadonlyArray<FleetEvent>,
  event: FleetEvent,
): ReadonlyArray<FleetEvent> =>
  [event, ...events.filter((one) => one.id !== event.id)]
    .sort((a, b) => b.id - a.id)
    .slice(0, FEED_LENGTH);

/** A row's text: the local time, the kind, the task and what happened. */
export const rowText = (event: FleetEvent): string => {
  const at = new Date(event.at);
  const time = Number.isNaN(at.getTime())
    ? "--:--"
    : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return `${time} ${event.kind} ${event.subject.task}: ${event.text}`;
};

const Message = UiSchema.TaggedEnum({
  Arrived: { event: FleetEvent },
  Clicked: { project: Schema.String, task: Schema.String },
});

/** The feed, fed by `events`. */
export const AlertFeed = (events: Stream.Stream<FleetEvent, string>) =>
  component({
    name: "AlertFeed",
    props: Schema.Struct({}),
    model: Schema.Struct({ events: Schema.Array(FleetEvent) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ events: [] }),
    update: ($, message) =>
      Message.match(message, {
        Arrived: ({ event }) => $.evolve({ events: withEvent($.model.events, event) }),
        Clicked: ({ project, task }) => $.run(PanToTask.make({ project, id: task })),
      }),
    subscriptions: () => [
      Subscription.make(
        "events",
        events.pipe(
          Stream.map((event) => Message.Arrived({ event })),
          // A stream that stops is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .stack(
          h.text(model.events.length === 0 ? "no events yet" : "events"),
          model.events.map((event) =>
            h
              .button()
              .on(
                "click",
                Message.Clicked({ project: event.subject.project, task: event.subject.task }),
              )
              .children(rowText(event)),
          ),
        )
        .gap(4),
  });

export default definePlugin({
  id: "alert-feed",
  inject: { events: FleetEvents },
  activate: (context, { events }) =>
    context.view(viewOf("feed", "hud.right", AlertFeed(events))).pipe(Effect.asVoid),
});
