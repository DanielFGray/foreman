/**
 * command-card: the actions for the operator's selection, as buttons in slot
 * `hud.bottom`. It is the one place actions live. `?` lists every binding the
 * keymap has, including the typing actions.
 *
 * Two sources feed it. The canvas's actions come from the client's keymap
 * table (`CanvasSink.actions`), the same table the palette lists, so no key is
 * described twice, and a button runs its action as its key would. Other
 * plugins offer actions on the selected task, card or project through the
 * `Offers` service the card provides (`offers.ts`): the task card's row
 * actions, the power panel's End. An offer that ends work asks for a second
 * click, and one that takes notes shows a notes field.
 */
import { Effect, Option, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { CanvasAction, Selectable } from "../../src/contract.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { RunAction, Select, viewFor, type CanvasSink } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { buttonLabel, buttonsFor, helpLines } from "./card.ts";
import { isFor, makeOfferBoard, Offers, type Offer } from "./offers.ts";

/** Space between the card's buttons; the keys under `?` stand four times as far apart. */
const GAP = 4;

/** What the card keeps of an offer: everything but how to run it. */
const OfferRow = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  target: Selectable,
  confirm: Schema.Boolean,
  needsNotes: Schema.Boolean,
});

const Message = UiSchema.TaggedEnum({
  Actions: { actions: Schema.Array(CanvasAction) },
  Offered: { offers: Schema.Array(OfferRow) },
  Selected: { selection: Schema.NullOr(Selectable) },
  /** A button was pressed: it carries the selection it was drawn for. */
  Pressed: { name: Schema.String, selection: Schema.NullOr(Selectable) },
  /** An offer's button was pressed. */
  Chose: { key: Schema.String },
  Typed: { value: Schema.String },
  Ran: { note: Schema.String },
  Toggled: {},
  Deselected: {},
});

/** The card, fed by the client's keymap table and selection, and the offers on the board. */
export const CommandCard = (
  sources: Pick<CanvasSink, "actions" | "selection"> & {
    readonly offers: Stream.Stream<ReadonlyArray<Offer>>;
  },
) => {
  // How to run each offer, by key: a function cannot live in the model.
  let runs: ReadonlyMap<string, Offer["run"]> = new Map();
  const RunOffer = Command.make(
    "RunOffer",
    { args: { key: Schema.String, notes: Schema.String } },
    ({ key, notes }) =>
      (runs.get(key)?.(notes) ?? Effect.fail("that action is no longer offered")).pipe(
        Effect.catch((reason) => Effect.succeed(reason)),
        Effect.map((note) => Message.Ran({ note })),
      ),
  );
  return component({
    name: "CommandCard",
    props: Schema.Struct({}),
    model: Schema.Struct({
      actions: Schema.Array(CanvasAction),
      offers: Schema.Array(OfferRow),
      selection: Schema.NullOr(Selectable),
      open: Schema.Boolean,
      /** The offer whose confirming second click is awaited. */
      armed: Schema.NullOr(Schema.String),
      notes: Schema.String,
      note: Schema.String,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      actions: [],
      offers: [],
      selection: null,
      open: false,
      armed: null,
      notes: "",
      note: "",
    }),
    update: ($, message) =>
      Message.match(message, {
        Actions: ({ actions }) => $.evolve({ actions }),
        Offered: ({ offers }) => $.evolve({ offers }),
        Selected: ({ selection }) => $.evolve({ selection, armed: null, notes: "", note: "" }),
        Pressed: ({ name, selection }) => $.run(RunAction.make({ name, selection })),
        Chose: ({ key }) => {
          const offer = $.model.offers.find((one) => one.key === key);
          if (offer === undefined) return $.model;
          if (offer.confirm && $.model.armed !== key) return $.evolve({ armed: key });
          if (offer.needsNotes && $.model.notes.trim() === "")
            return $.evolve({ armed: null, note: `${offer.label} needs notes` });
          return $.evolve({ armed: null, note: "" }).run(
            RunOffer.make({ key, notes: $.model.notes }),
          );
        },
        Typed: ({ value }) => $.evolve({ notes: value }),
        Ran: ({ note }) => $.evolve({ note, notes: "" }),
        Toggled: () => $.evolve({ open: !$.model.open }),
        Deselected: () => $.run(Select.make({ selection: null })),
      }),
    subscriptions: () => [
      Subscription.make(
        "actions",
        sources.actions.pipe(
          Stream.map((actions) => Message.Actions({ actions: [...actions] })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "offers",
        sources.offers.pipe(
          Stream.map((offers) => {
            runs = new Map(offers.map((offer) => [offer.key, offer.run]));
            return Message.Offered({
              offers: offers.map(({ key, label, target, confirm, needsNotes }) => ({
                key,
                label,
                target,
                confirm,
                needsNotes,
              })),
            });
          }),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "selection",
        sources.selection.pipe(
          Stream.map((selection) => Message.Selected({ selection: Option.getOrNull(selection) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const offered = model.offers.filter((offer) => isFor(offer.target, model.selection));
      const buttons = [
        ...offered.map((offer) =>
          h
            .button()
            .on("click", Message.Chose({ key: offer.key }))
            .children(model.armed === offer.key ? `${offer.label}?` : offer.label),
        ),
        ...buttonsFor(model.actions, model.selection).map((action) =>
          h
            .button()
            .on("click", Message.Pressed({ name: action.name, selection: model.selection }))
            .children(buttonLabel(action)),
        ),
        model.selection !== null &&
          h.button().on("click", Message.Deselected()).children("deselect"),
        h
          .button()
          .on("click", Message.Toggled())
          .children(model.open ? "hide keys" : "?"),
      ];
      // The canvas wraps the keys, and the buttons, to the width it has.
      return h.stack(
        model.open && h.flow(...helpLines(model.actions).map((line) => h.text(line))).gap(GAP * 4),
        h.flow(...buttons).gap(GAP),
        offered.some((offer) => offer.needsNotes) &&
          h
            .input()
            .value(model.notes)
            .placeholder(
              `notes for ${offered
                .filter((offer) => offer.needsNotes)
                .map((offer) => offer.label)
                .join(", ")}`,
            )
            .on("change", (event) => Message.Typed({ value: event.value })),
        model.note !== "" && h.text(model.note),
      );
    },
  });
};

export default definePlugin({
  id: "command-card",
  provide: [Offers],
  activate: (context) =>
    Effect.gen(function* () {
      const { board, all } = yield* makeOfferBoard;
      yield* context.view(
        viewFor("command-card", "hud.bottom", (canvas) =>
          CommandCard({ actions: canvas.actions, selection: canvas.selection, offers: all }),
        ),
      );
      yield* context.provide(Offers, board);
    }),
});
