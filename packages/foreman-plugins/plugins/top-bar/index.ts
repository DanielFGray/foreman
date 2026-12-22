/**
 * top-bar: the fleet's state and controls, in the top strip beside other
 * plugins' panels. The RAM meter there is the `power` plugin's. The bar flows:
 * where the screen runs out it wraps to a second line.
 *
 * Changes to fleet mode and slot count are the operator's explicit clicks,
 * sent as policy verbs through the `Fleet` service; the bar never sends one on
 * its own. A verb foreman refuses shows its reason in the bar.
 */
import { Effect, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FactoryView } from "foreman/factory-view";
import { definePlugin } from "trellis";
import { component, panel, Panels } from "trellis/panels";
import { Factory, Fleet, type FleetControl } from "../../src/foreman-client.ts";
import { fleetState, heavyMeter, type MeterParts, quotaMeter, slotsMeter } from "./state.ts";

const Meter = Schema.Struct({
  label: Schema.String,
  value: Schema.NullOr(Schema.Finite),
  figure: Schema.String,
  tip: Schema.String,
});

const Reading = Schema.Struct({
  fleet: Schema.Struct({ text: Schema.String, role: Schema.String, tip: Schema.String }),
  mode: FactoryView.fields.mode,
  slots: Schema.Int,
  slotsMeter: Meter,
  meters: Schema.Array(Meter),
  heavy: Meter,
});

const Message = UiSchema.TaggedEnum({
  Read: { reading: Schema.NullOr(Reading) },
  Pause: {},
  Resume: {},
  Drain: {},
  Slots: { count: Schema.Int },
  Failed: { reason: Schema.String },
  Done: {},
});

const readingOf = (view: FactoryView): typeof Reading.Type => ({
  fleet: fleetState(view),
  mode: view.mode,
  slots: view.slots,
  slotsMeter: slotsMeter(view),
  meters: view.meters.map(quotaMeter),
  heavy: heavyMeter(view),
});

/** The bar's view: `factory` feeds it, and `fleet` is what the operator's clicks call. */
export const TopBar = (sources: {
  readonly factory: Stream.Stream<FactoryView>;
  readonly fleet: FleetControl;
}) => {
  const ask = (verb: Effect.Effect<void, { readonly detail: string }>) =>
    verb.pipe(
      Effect.map(() => Message.Done()),
      Effect.catch((error) => Effect.succeed(Message.Failed({ reason: error.detail }))),
    );
  const Pause = Command.make("Pause", { args: {} }, () => ask(sources.fleet.pause));
  const Resume = Command.make("Resume", { args: {} }, () => ask(sources.fleet.resume));
  const Drain = Command.make("Drain", { args: {} }, () => ask(sources.fleet.drain));
  const SetSlots = Command.make("SetSlots", { args: { count: Schema.Int } }, ({ count }) =>
    ask(sources.fleet.setSlots(count)),
  );
  return component({
    name: "TopBar",
    props: Schema.Struct({}),
    model: Schema.Struct({
      reading: Schema.NullOr(Reading),
      failure: Schema.NullOr(Schema.String),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ reading: null, failure: null }),
    update: ($, message) =>
      Message.match(message, {
        Read: ({ reading }) => $.evolve({ reading }),
        Pause: () => $.evolve({ failure: null }).run(Pause.make({})),
        Resume: () => $.evolve({ failure: null }).run(Resume.make({})),
        Drain: () => $.evolve({ failure: null }).run(Drain.make({})),
        Slots: ({ count }) =>
          count < 1 ? $.model : $.evolve({ failure: null }).run(SetSlots.make({ count })),
        Failed: ({ reason }) => $.evolve({ failure: reason }),
        Done: () => $.model,
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        sources.factory.pipe(
          Stream.map((view) => Message.Read({ reading: readingOf(view) })),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const reading = model.reading;
      if (reading === null) return h.text("fleet: waiting for foreman").role("muted");
      // The slots and the heavy queue fill as work runs, which is no warning,
      // so they name their role; a quota fills toward a wall, so the page
      // colours it by how full it is.
      const meter = (parts: MeterParts, role = "") =>
        h
          .meter()
          .label(parts.label)
          .value(parts.value)
          .figure(parts.figure)
          .role(role)
          .tip(parts.tip);
      return h
        .flow(
          // A flow wraps where the bar runs out; each group stays on one line.
          h
            .row(
              h.dot().role(reading.fleet.role).tip(reading.fleet.tip),
              h.text(`fleet ${reading.fleet.text}`),
              ...(reading.mode === "running"
                ? [h.button().on("click", Message.Drain()).children("drain")]
                : []),
              ...(reading.mode === "paused"
                ? []
                : [h.button().on("click", Message.Pause()).children("pause")]),
              ...(reading.mode === "running"
                ? []
                : [h.button().on("click", Message.Resume()).children("resume")]),
            )
            .gap(8),
          h
            .row(
              meter(reading.slotsMeter, "status_working"),
              h
                .button()
                .on("click", Message.Slots({ count: reading.slots - 1 }))
                .children("−"),
              h
                .button()
                .on("click", Message.Slots({ count: reading.slots + 1 }))
                .children("+"),
            )
            .gap(6),
          reading.meters.map((one) => meter(one)),
          meter(reading.heavy, "status_working"),
          model.failure === null ? null : h.text(model.failure).role("status_error"),
        )
        .gap(16);
    },
  });
};

export default definePlugin({
  id: "top-bar",
  inject: { factory: Factory, fleet: Fleet, panels: Panels },
  activate: ({ factory, fleet, panels }) =>
    panels.add(panel({ name: "bar", slot: "top", title: "Fleet" }, TopBar({ factory, fleet }))),
});
