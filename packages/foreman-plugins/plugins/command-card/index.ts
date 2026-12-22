/**
 * command-card: the actions for what the operator selected, as buttons in the
 * right dock. It is the one place actions on a selection live, and it shows
 * only while something is selected.
 *
 * Other plugins offer the actions through the `Offers` service the card
 * provides (`src/offers.ts`): a task's status moves and row actions, a
 * project's terminals to open, the end of a leftover process. An offer that
 * ends work asks for a second click, and one that takes notes shows a notes
 * field.
 */
import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { contributions, definePlugin, provide, type Contributions } from "trellis";
import { component, panel, Panels, ShowTerminal } from "trellis/panels";
import { Offers, offersFor, said, type Offer, type OffersFor } from "../../src/offers.ts";
import { Selectable, Selection, selectOn, type Selected } from "../../src/selection.ts";

/** Space between the card's cells. */
const GAP = 6;

/** What the card keeps of an offer: everything but how to run it. */
const OfferRow = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  confirm: Schema.Boolean,
  needsNotes: Schema.Boolean,
  disabled: Schema.Boolean,
  warns: Schema.Boolean,
});

const rowOf = (offer: Offer): typeof OfferRow.Type => ({
  key: offer.key,
  label: offer.label,
  confirm: offer.confirm,
  needsNotes: offer.needsNotes,
  disabled: offer.disabled,
  warns: offer.warn !== undefined,
});

const Message = UiSchema.TaggedEnum({
  Offered: { offers: Schema.Array(OfferRow) },
  Selected: { selection: Schema.NullOr(Selectable) },
  /** An offer's button was pressed. */
  Chose: { key: Schema.String },
  /** What an offer's `warn` found at the click: a line that asks for a second click, or null. */
  Warned: { key: Schema.String, warning: Schema.NullOr(Schema.String) },
  Typed: { value: Schema.String },
  /** An offer ran; it may have started a terminal to open. */
  Ran: { note: Schema.String, terminal: Schema.NullOr(Schema.String) },
  Deselected: {},
});

/** The card, fed by the selection and the offers on the board. */
export const CommandCard = (sources: {
  readonly selection: Selected;
  readonly offers: Contributions<OffersFor>["changes"];
}) => {
  const Select = selectOn(sources.selection);
  // How to run each offer, by key: a function cannot live in the model.
  let runs: ReadonlyMap<string, Offer["run"]> = new Map();
  const RunOffer = Command.make(
    "RunOffer",
    { args: { key: Schema.String, notes: Schema.String } },
    ({ key, notes }) =>
      (runs.get(key)?.(notes) ?? Effect.fail("that action is no longer offered")).pipe(
        Effect.catch((reason) => Effect.succeed(said(reason))),
        Effect.map((done) =>
          Message.Ran({ note: done.note, terminal: Option.getOrNull(done.terminal) }),
        ),
      ),
  );
  // The same, for the offers that look at the world before they ask for a second click.
  let warns: ReadonlyMap<string, NonNullable<Offer["warn"]>> = new Map();
  const Warn = Command.make("Warn", { args: { key: Schema.String } }, ({ key }) =>
    (warns.get(key) ?? Effect.succeed(null)).pipe(
      Effect.catch((reason) => Effect.succeed(reason)),
      Effect.map((warning) => Message.Warned({ key, warning })),
    ),
  );
  return component({
    name: "CommandCard",
    props: Schema.Struct({}),
    model: Schema.Struct({
      offers: Schema.Array(OfferRow),
      selection: Schema.NullOr(Selectable),
      /** The offer whose confirming second click is awaited. */
      armed: Schema.NullOr(Schema.String),
      notes: Schema.String,
      note: Schema.String,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      offers: [],
      selection: null,
      armed: null,
      notes: "",
      note: "",
    }),
    update: ($, message) => {
      // The click that counts: the notes are there, so the offer runs.
      const start = (offer: (typeof OfferRow)["Type"]) =>
        offer.needsNotes && $.model.notes.trim() === ""
          ? $.evolve({ armed: null, note: `${offer.label} needs notes` })
          : $.evolve({ armed: null, note: "" }).run(
              RunOffer.make({ key: offer.key, notes: $.model.notes }),
            );
      return Message.match(message, {
        Offered: ({ offers }) => $.evolve({ offers }),
        Selected: ({ selection }) =>
          $.evolve({ selection, offers: [], armed: null, notes: "", note: "" }),
        Chose: ({ key }) => {
          const offer = $.model.offers.find((one) => one.key === key);
          if (offer === undefined || offer.disabled) return $.model;
          if (offer.confirm && $.model.armed !== key) return $.evolve({ armed: key });
          if (offer.warns && $.model.armed !== key) return $.run(Warn.make({ key }));
          return start(offer);
        },
        Warned: ({ key, warning }) => {
          const offer = $.model.offers.find((one) => one.key === key);
          if (offer === undefined) return $.model;
          return warning === null ? start(offer) : $.evolve({ armed: key, note: warning });
        },
        Typed: ({ value }) => $.evolve({ notes: value }),
        Ran: ({ note, terminal }) => {
          const ran = $.evolve({ note, notes: "" });
          return terminal === null ? ran : ran.run(ShowTerminal.make({ address: terminal }));
        },
        Deselected: () => $.run(Select.make({ selection: null })),
      });
    },
    subscriptions: () => [
      Subscription.make(
        "selection",
        SubscriptionRef.changes(sources.selection).pipe(
          Stream.switchMap((selection) =>
            Stream.succeed(Message.Selected({ selection: Option.getOrNull(selection) })).pipe(
              Stream.concat(
                Option.match(selection, {
                  onNone: () => Stream.empty,
                  onSome: (selected) =>
                    offersFor(sources.offers, selected).pipe(
                      Stream.map((offers) => {
                        runs = new Map(offers.map((offer) => [offer.key, offer.run]));
                        warns = new Map(
                          offers.flatMap((offer) => (offer.warn ? [[offer.key, offer.warn]] : [])),
                        );
                        return Message.Offered({ offers: offers.map(rowOf) });
                      }),
                    ),
                }),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      if (model.selection === null) return h.stack();
      const offered = model.offers;
      const cells = [
        ...offered.map((offer) =>
          h
            .button()
            .disabled(offer.disabled)
            .on("click", Message.Chose({ key: offer.key }))
            .children(model.armed === offer.key ? `${offer.label}?` : offer.label),
        ),
        h.button().on("click", Message.Deselected()).children("deselect"),
      ];
      return h
        .panel(
          h.flow(...cells).gap(GAP),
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
          model.note !== "" && h.text(model.note).role("muted"),
        )
        .title(titleOf(model.selection))
        .gap(8);
    },
  });
};

export default definePlugin({
  id: "command-card",
  inject: { selection: Selection, panels: Panels },
  provide: [Offers],
  activate: ({ selection, panels }) =>
    Effect.gen(function* () {
      const offers = yield* contributions<OffersFor>();
      yield* panels.add(
        panel(
          { name: "card", slot: "right", title: "Actions" },
          CommandCard({ selection, offers: offers.changes }),
        ),
      );
      yield* provide(Offers, offers);
    }),
});

/** The card's title: what its commands act on. */
const titleOf = (selection: Selectable) =>
  selection._tag === "Task" ? "task actions" : `project ${selection.name}`;
