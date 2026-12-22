/**
 * alert-feed: what happened in the fleet, newest first, in the right dock.
 * It reads the contract's `Events` stream (the `FleetEvents` service of
 * `foreman-client`): dispatches, decisions, returns, landings, parks and
 * walls. A row is one line: the time, the kind in its colour, what happened
 * and then the task's title (a narrow list cuts the title first), and the
 * task's id. A click selects the task.
 *
 * An event names its task by id only, so the title comes from the factory
 * reading's tokens; a task that is not on the floor shows what happened alone.
 */
import { Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { type EventKind, FleetEvent } from "foreman/fleet-events";
import { Factory, FleetEvents } from "../../src/foreman-client.ts";
import { definePlugin } from "trellis";
import { component, panel, Panels } from "trellis/panels";
import { Selection, selectOn, type Selected } from "../../src/selection.ts";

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

/**
 * The colour role of each kind: a landing as done well, a park as a
 * warning, a return as blocked work, a wall as a wait; a dispatch and a
 * decision in the body's colour, since the event does not say which exit
 * was named.
 */
export const KIND_ROLE = {
  dispatched: "",
  decided: "",
  returned: "status_blocked",
  landed: "ok",
  parked: "warning",
  wall: "status_working",
} as const satisfies Record<EventKind, string>;

/** The local time of an ISO instant, as "14:05", or "--:--" when it does not parse. */
export const clock = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? "--:--"
    : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
};

/** The task titles a reading names: task id -> title. */
export const titlesOf = (view: FactoryView): Record<string, string> =>
  Object.fromEntries(
    view.boxes.flatMap((box) => box.tokens.map((token) => [token.key, token.label])),
  );

/**
 * The titles worth keeping: those `reading` names, and those already known
 * for a task the feed still shows, so a landed task that left the floor keeps
 * its title while its events stay.
 */
export const keptTitles = (
  known: Readonly<Record<string, string>>,
  reading: Readonly<Record<string, string>>,
  events: ReadonlyArray<FleetEvent>,
): Record<string, string> => {
  const shown = new Set(events.map((event) => event.subject.task));
  return {
    ...Object.fromEntries(Object.entries(known).filter(([task]) => shown.has(task))),
    ...reading,
  };
};

const Message = UiSchema.TaggedEnum({
  Arrived: { event: FleetEvent },
  Read: { titles: Schema.Record(Schema.String, Schema.String) },
  Clicked: { project: Schema.String, task: Schema.String },
});

/** The feed, fed by `events`, with titles from the factory `readings`; a click sets `selection`. */
export const AlertFeed = (
  events: Stream.Stream<FleetEvent, string>,
  readings: Stream.Stream<FactoryView, string>,
  selection: Selected,
) => {
  const Select = selectOn(selection);
  return component({
    name: "AlertFeed",
    props: Schema.Struct({}),
    model: Schema.Struct({
      events: Schema.Array(FleetEvent),
      titles: Schema.Record(Schema.String, Schema.String),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ events: [], titles: {} }),
    update: ($, message) =>
      Message.match(message, {
        Arrived: ({ event }) => $.evolve({ events: withEvent($.model.events, event) }),
        Read: ({ titles }) =>
          $.evolve({ titles: keptTitles($.model.titles, titles, $.model.events) }),
        Clicked: ({ project, task }) =>
          $.run(Select.make({ selection: { _tag: "Task", id: task, project } })),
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
      Subscription.make(
        "titles",
        readings.pipe(
          Stream.map((view) => Message.Read({ titles: titlesOf(view) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .panel()
        .title(model.events.length === 0 ? "events: none yet" : "events")
        .children(
          model.events.map((event) => {
            const title = model.titles[event.subject.task];
            return h
              .line()
              .lead(clock(event.at))
              .word(event.kind, KIND_ROLE[event.kind])
              .text(title === undefined ? event.text : `${event.text} · ${title}`)
              .detail(event.subject.task)
              .tip(`${event.subject.project} ${event.subject.task}: ${event.text}`)
              .on(
                "click",
                Message.Clicked({ project: event.subject.project, task: event.subject.task }),
              );
          }),
        )
        .gap(2),
  });
};

export default definePlugin({
  id: "alert-feed",
  inject: { events: FleetEvents, factory: Factory, selection: Selection, panels: Panels },
  activate: ({ events, factory, selection, panels }) =>
    panels.add(
      panel(
        { name: "feed", slot: "right", title: "Events", onDemand: true },
        AlertFeed(events, factory, selection),
      ),
    ),
});
