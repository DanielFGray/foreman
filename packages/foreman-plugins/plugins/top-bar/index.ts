/**
 * top-bar: the fleet's state in slot `hud.top`: the dispatcher (running,
 * paused, idle, failed), a pause or resume button, running agents against
 * slots with a button each to take one away or add one, the fleet-wide mode of
 * each step (author, climb, review, publish, land), a meter per provider's
 * quota, and the machine-wide heavy queue. The RAM meter is the `power`
 * plugin's, in the same slot. The bar flows: where the screen runs out it
 * wraps to a second line.
 *
 * Pausing, resuming and the slot count are the operator's explicit clicks,
 * sent as policy verbs through the `Fleet` service; the bar never sends one on
 * its own. A verb foreman refuses shows its reason in the bar.
 */
import { Effect, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import type { Policy } from "foreman/policy";
import { Factory, Fleet, FleetPolicy, type FleetControl } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { fleetText, heavyText, heavyTip, meterText, slotsText, stepModesText } from "./state.ts";

const Reading = Schema.Struct({
  fleet: Schema.String,
  paused: Schema.Boolean,
  slots: Schema.Int,
  slotsText: Schema.String,
  meters: Schema.Array(Schema.String),
  heavy: Schema.String,
  heavyTip: Schema.Array(Schema.String),
});

const Message = UiSchema.TaggedEnum({
  Read: { reading: Schema.NullOr(Reading) },
  Steps: { steps: Schema.String },
  Pause: {},
  Resume: {},
  Slots: { count: Schema.Int },
  Failed: { reason: Schema.String },
  Done: {},
});

const readingOf = (view: FactoryView): typeof Reading.Type => ({
  fleet: fleetText(view).text,
  paused: view.paused,
  slots: view.slots,
  slotsText: slotsText(view),
  meters: view.meters.map(meterText),
  heavy: heavyText(view),
  heavyTip: heavyTip(view),
});

/** The bar's view: `factory` feeds it, `fleet` is what the operator's clicks call. */
export const TopBar = (sources: {
  readonly factory: Stream.Stream<FactoryView>;
  readonly fleet: FleetControl;
  readonly policy: Stream.Stream<Policy, string>;
}) => {
  const ask = (verb: Effect.Effect<void, { readonly detail: string }>) =>
    verb.pipe(
      Effect.map(() => Message.Done()),
      Effect.catch((error) => Effect.succeed(Message.Failed({ reason: error.detail }))),
    );
  const Pause = Command.make("Pause", { args: {} }, () => ask(sources.fleet.pause));
  const Resume = Command.make("Resume", { args: {} }, () => ask(sources.fleet.resume));
  const SetSlots = Command.make("SetSlots", { args: { count: Schema.Int } }, ({ count }) =>
    ask(sources.fleet.setSlots(count)),
  );

  return component({
    name: "TopBar",
    props: Schema.Struct({}),
    model: Schema.Struct({
      reading: Schema.NullOr(Reading),
      steps: Schema.NullOr(Schema.String),
      failure: Schema.NullOr(Schema.String),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ reading: null, steps: null, failure: null }),
    update: ($, message) =>
      Message.match(message, {
        Read: ({ reading }) => $.evolve({ reading }),
        Steps: ({ steps }) => $.evolve({ steps }),
        Pause: () => $.evolve({ failure: null }).run(Pause.make({})),
        Resume: () => $.evolve({ failure: null }).run(Resume.make({})),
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
      Subscription.make(
        "policy",
        sources.policy.pipe(
          Stream.map((policy) => Message.Steps({ steps: stepModesText(policy) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const reading = model.reading;
      if (reading === null) return h.flow(h.text("fleet: waiting for foreman"));
      return h
        .flow(
          // A flow wraps where the bar runs out; each group stays on one line.
          h
            .row(
              h.text(`fleet ${reading.fleet}`),
              reading.paused
                ? h.button().on("click", Message.Resume()).children("resume")
                : h.button().on("click", Message.Pause()).children("pause"),
            )
            .gap(10),
          h
            .row(
              h.text(reading.slotsText),
              h
                .button()
                .on("click", Message.Slots({ count: reading.slots - 1 }))
                .children("−"),
              h
                .button()
                .on("click", Message.Slots({ count: reading.slots + 1 }))
                .children("+"),
            )
            .gap(10),
          model.steps === null ? null : h.text(model.steps),
          reading.meters.map((meter) => h.text(meter)),
          h.text(reading.heavy),
          model.failure === null ? null : h.text(model.failure),
        )
        .gap(10);
    },
  });
};

export default definePlugin({
  id: "top-bar",
  inject: { factory: Factory, fleet: Fleet, policy: FleetPolicy },
  activate: (context, { factory, fleet, policy }) =>
    context.view(viewOf("bar", "hud.top", TopBar({ factory, fleet, policy }))).pipe(Effect.asVoid),
});
