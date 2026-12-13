/**
 * top-bar: the fleet's state in slot `hud.top`: the dispatcher (running,
 * paused, idle, failed), a pause or resume button, running agents against
 * slots with a button each to take one away or add one, the fleet-wide mode of
 * each step (author, climb, review, publish, land), a meter per account's
 * quota, and the machine-wide heavy queue. It leads with a button for each
 * panel another plugin lists on its `Panels` board (`panels.ts`), such as the
 * ladder and the tasks panel. The RAM meter is the `power`
 * plugin's, in the same slot. The bar flows: where the screen runs out it
 * wraps to a second line.
 *
 * Pausing, resuming and the slot count are the operator's explicit clicks,
 * sent as policy verbs through the `Fleet` service; the bar never sends one on
 * its own. A verb foreman refuses shows its reason in the bar.
 */
import { Effect, Schema, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import type { Policy } from "foreman/policy";
import { Factory, Fleet, FleetPolicy, type FleetControl } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { makePanelBoard, Panels, type Panel } from "./panels.ts";
import {
  fleetState,
  heavyMeter,
  type MeterParts,
  quotaMeter,
  slotsMeter,
  stepChips,
} from "./state.ts";

const Meter = Schema.Struct({
  label: Schema.String,
  value: Schema.NullOr(Schema.Finite),
  figure: Schema.String,
  tip: Schema.String,
});

const Reading = Schema.Struct({
  fleet: Schema.Struct({ text: Schema.String, role: Schema.String, tip: Schema.String }),
  paused: Schema.Boolean,
  slots: Schema.Int,
  slotsMeter: Meter,
  meters: Schema.Array(Meter),
  heavy: Meter,
});

const Chip = Schema.Struct({ step: Schema.String, mode: Schema.String, role: Schema.String });
const PanelButton = Schema.Struct({ key: Schema.String, label: Schema.String });

const Message = UiSchema.TaggedEnum({
  Read: { reading: Schema.NullOr(Reading) },
  Steps: { steps: Schema.Array(Chip) },
  Panels: { panels: Schema.Array(PanelButton) },
  Flip: { key: Schema.String },
  Pause: {},
  Resume: {},
  Slots: { count: Schema.Int },
  Failed: { reason: Schema.String },
  Done: {},
});

const readingOf = (view: FactoryView): typeof Reading.Type => ({
  fleet: fleetState(view),
  paused: view.paused,
  slots: view.slots,
  slotsMeter: slotsMeter(view),
  meters: view.meters.map(quotaMeter),
  heavy: heavyMeter(view),
});

/**
 * The bar's view: `factory` feeds it, `fleet` is what the operator's clicks
 * call, and `panels` are the panels its buttons open.
 */
export const TopBar = (sources: {
  readonly factory: Stream.Stream<FactoryView>;
  readonly fleet: FleetControl;
  readonly policy: Stream.Stream<Policy, string>;
  readonly panels: SubscriptionRef.SubscriptionRef<ReadonlyArray<Panel>>;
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
  const FlipPanel = Command.make("FlipPanel", { args: { key: Schema.String } }, ({ key }) =>
    SubscriptionRef.get(sources.panels).pipe(
      Effect.flatMap((panels) => {
        const panel = panels.find((one) => one.key === key);
        return panel === undefined
          ? Effect.void
          : SubscriptionRef.update(panel.open, (was) => !was);
      }),
      Effect.as(Message.Done()),
    ),
  );

  return component({
    name: "TopBar",
    props: Schema.Struct({}),
    model: Schema.Struct({
      reading: Schema.NullOr(Reading),
      steps: Schema.NullOr(Schema.Array(Chip)),
      panels: Schema.Array(PanelButton),
      failure: Schema.NullOr(Schema.String),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ reading: null, steps: null, panels: [], failure: null }),
    update: ($, message) =>
      Message.match(message, {
        Read: ({ reading }) => $.evolve({ reading }),
        Steps: ({ steps }) => $.evolve({ steps }),
        Panels: ({ panels }) => $.evolve({ panels }),
        Flip: ({ key }) => $.run(FlipPanel.make({ key })),
        Pause: () => $.evolve({ failure: null }).run(Pause.make({})),
        Resume: () => $.evolve({ failure: null }).run(Resume.make({})),
        Slots: ({ count }) =>
          count < 1 ? $.model : $.evolve({ failure: null }).run(SetSlots.make({ count })),
        Failed: ({ reason }) => $.evolve({ failure: reason }),
        Done: () => $.model,
      }),
    subscriptions: () => [
      Subscription.make(
        "panels",
        SubscriptionRef.changes(sources.panels).pipe(
          Stream.map((panels) =>
            Message.Panels({ panels: panels.map(({ key, label }) => ({ key, label })) }),
          ),
        ),
      ),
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
          Stream.map((policy) => Message.Steps({ steps: stepChips(policy) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const reading = model.reading;
      const panels =
        model.panels.length === 0
          ? null
          : h
              .row(
                model.panels.map((panel) =>
                  h
                    .button()
                    .on("click", Message.Flip({ key: panel.key }))
                    .children(panel.label),
                ),
              )
              .gap(8);
      if (reading === null)
        return h.flow(panels, h.text("fleet: waiting for foreman").role("muted")).gap(16);
      // The slots and the heavy queue fill as work runs, which is no warning,
      // so they name their role; a quota fills toward a wall, so the canvas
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
          panels,
          h
            .row(
              h.dot().role(reading.fleet.role).tip(reading.fleet.tip),
              h.text(`fleet ${reading.fleet.text}`),
              reading.paused
                ? h.button().on("click", Message.Resume()).children("resume")
                : h.button().on("click", Message.Pause()).children("pause"),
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
          model.steps === null
            ? null
            : h
                .row(
                  model.steps.map((chip) =>
                    h.chip().role(chip.role).tip(`${chip.step}: ${chip.mode}`).children(chip.step),
                  ),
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
  inject: { factory: Factory, fleet: Fleet, policy: FleetPolicy },
  provide: [Panels],
  activate: (context, { factory, fleet, policy }) =>
    Effect.gen(function* () {
      const { board, panels } = yield* makePanelBoard;
      yield* context.view(
        viewOf("bar", "hud.top", "Top bar", TopBar({ factory, fleet, policy, panels })),
      );
      yield* context.provide(Panels, board);
    }),
});
