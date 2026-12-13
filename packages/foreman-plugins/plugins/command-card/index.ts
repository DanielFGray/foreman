/**
 * command-card: the actions for the operator's selection, as buttons in slot
 * `hud.bottom`. It is the one place actions on a selection live. Its `?`
 * button, or the `?` key, opens the keys overlay (slot `hud.overlay`): every
 * binding the keymap has, the typing actions too, in a table; Escape or its
 * "hide keys" button closes it. An action that always applies has no button
 * on the card: the overlay names its keys and the palette runs it.
 *
 * Two sources feed it. The canvas's actions come from the client's keymap
 * table (`CanvasSink.actions`), the same table the palette lists, so no key is
 * described twice, and a button runs its action as its key would. Other
 * plugins offer actions on the selected task, card or project through the
 * `Offers` service the card provides (`offers.ts`): the task detail panel's
 * row actions, the power panel's End. An offer that ends work asks for a second
 * click, and one that takes notes shows a notes field.
 */
import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { CanvasAction, CanvasCommand, Selectable } from "../../src/contract.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { issue, RunAction, Select, viewFor, type CanvasSink } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { buttonsFor, helpRows, keysText, titleOf } from "./card.ts";
import { isFor, makeOfferBoard, Offers, said, type Offer } from "./offers.ts";

/** Space between the card's cells. */
const GAP = 6;

/** What the card keeps of an offer: everything but how to run it. */
const OfferRow = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  target: Selectable,
  confirm: Schema.Boolean,
  needsNotes: Schema.Boolean,
  disabled: Schema.Boolean,
  warns: Schema.Boolean,
});

const Message = UiSchema.TaggedEnum({
  Actions: { actions: Schema.Array(CanvasAction) },
  Offered: { offers: Schema.Array(OfferRow) },
  Selected: { selection: Schema.NullOr(Selectable) },
  /** A button was pressed: it carries the selection it was drawn for. */
  Pressed: { name: Schema.String, selection: Schema.NullOr(Selectable) },
  /** An offer's button was pressed. */
  Chose: { key: Schema.String },
  /** What an offer's `warn` found at the click: a line that asks for a second click, or null. */
  Warned: { key: Schema.String, warning: Schema.NullOr(Schema.String) },
  Typed: { value: Schema.String },
  Ran: { note: Schema.String, then: Schema.NullOr(CanvasCommand) },
  /** `?` was pressed: the keys overlay opens or closes. */
  Toggled: {},
  /** The overlay's flip reached the shared state. */
  Flipped: {},
  Deselected: {},
});

/** The card, fed by the client's keymap table and selection, and the offers on the board. */
export const CommandCard = (
  sources: Pick<CanvasSink, "actions" | "selection"> & {
    readonly offers: Stream.Stream<ReadonlyArray<Offer>>;
    /** Whether the keys overlay is open, shared with it. */
    readonly keys: SubscriptionRef.SubscriptionRef<boolean>;
  },
) => {
  const Flip = Command.make("Flip", { args: {} }, () =>
    SubscriptionRef.update(sources.keys, (open) => !open).pipe(Effect.as(Message.Flipped())),
  );
  // How to run each offer, by key: a function cannot live in the model.
  let runs: ReadonlyMap<string, Offer["run"]> = new Map();
  const RunOffer = Command.make(
    "RunOffer",
    { args: { key: Schema.String, notes: Schema.String } },
    ({ key, notes }) =>
      (runs.get(key)?.(notes) ?? Effect.fail("that action is no longer offered")).pipe(
        Effect.catch((reason) => Effect.succeed(said(reason))),
        Effect.map((done) => Message.Ran({ note: done.note, then: done.then })),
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
      actions: Schema.Array(CanvasAction),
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
      actions: [],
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
        Actions: ({ actions }) => $.evolve({ actions }),
        Offered: ({ offers }) => $.evolve({ offers }),
        Selected: ({ selection }) => $.evolve({ selection, armed: null, notes: "", note: "" }),
        Pressed: ({ name, selection }) => $.run(RunAction.make({ name, selection })),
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
        Ran: ({ note, then }) => {
          const ran = $.evolve({ note, notes: "" });
          return then === null ? ran : ran.run(issue(then));
        },
        Toggled: () => $.run(Flip.make({})),
        Flipped: () => $.model,
        Deselected: () => $.run(Select.make({ selection: null })),
      });
    },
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
            warns = new Map(
              offers.flatMap((offer) => (offer.warn ? [[offer.key, offer.warn]] : [])),
            );
            return Message.Offered({
              offers: offers.map(({ key, label, target, confirm, needsNotes, disabled, warn }) => ({
                key,
                label,
                target,
                confirm,
                needsNotes,
                disabled,
                warns: warn !== undefined,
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
      const cells = [
        ...offered.map((offer) =>
          h
            .button()
            .keys("")
            .disabled(offer.disabled)
            .on("click", Message.Chose({ key: offer.key }))
            .children(model.armed === offer.key ? `${offer.label}?` : offer.label),
        ),
        ...buttonsFor(model.actions, model.selection).map((action) =>
          h
            .button()
            .keys(keysText(action))
            .on("click", Message.Pressed({ name: action.name, selection: model.selection }))
            .children(action.description),
        ),
        model.selection !== null &&
          h.button().keys("").on("click", Message.Deselected()).children("deselect"),
        h.button().keys("?").on("click", Message.Toggled()).children("keys"),
      ];
      // The canvas wraps the cells to the width it has, so they stand as a grid.
      return h
        .panel(
          model.selection === null && h.text("select a card, a task or a project").role("muted"),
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

const KeysMessage = UiSchema.TaggedEnum({
  Actions: { actions: Schema.Array(CanvasAction) },
  Open: { open: Schema.Boolean },
  Flip: {},
  Close: {},
  Settled: {},
});

/** The most rows a column of the keys table holds; the rows split evenly over as few columns as that allows. */
const KEYS_PER_COLUMN = 24;

/**
 * The keys overlay: every binding, as a table of keys and what they do. `?`
 * opens and closes it while no card types; Escape and its button close it.
 * Its state is `keys`, shared with the card's `?` button.
 */
export const KeysOverlay = (
  sources: Pick<CanvasSink, "actions"> & {
    readonly keys: SubscriptionRef.SubscriptionRef<boolean>;
  },
) => {
  const Set = Command.make("Set", { args: { open: Schema.NullOr(Schema.Boolean) } }, ({ open }) =>
    SubscriptionRef.update(sources.keys, (was) => open ?? !was).pipe(
      Effect.as(KeysMessage.Settled()),
    ),
  );
  return component({
    name: "Keys",
    props: Schema.Struct({}),
    model: Schema.Struct({ actions: Schema.Array(CanvasAction), open: Schema.Boolean }),
    message: KeysMessage,
    events: Schema.Never,
  }).make({
    init: () => ({ actions: [], open: false }),
    update: ($, message) =>
      KeysMessage.match(message, {
        Actions: ({ actions }) => $.evolve({ actions }),
        Open: ({ open }) => $.evolve({ open }),
        Flip: () => $.run(Set.make({ open: null })),
        Close: () => $.run(Set.make({ open: false })),
        Settled: () => $.model,
      }),
    subscriptions: () => [
      Subscription.make(
        "actions",
        sources.actions.pipe(
          Stream.map((actions) => KeysMessage.Actions({ actions: [...actions] })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "open",
        SubscriptionRef.changes(sources.keys).pipe(
          Stream.map((open) => KeysMessage.Open({ open })),
        ),
      ),
    ],
    view: (h, model) => {
      const toggle = h.key().chord("shift+slash").on("press", KeysMessage.Flip());
      if (!model.open) return toggle;
      const rows = helpRows(model.actions);
      const count = Math.ceil(rows.length / KEYS_PER_COLUMN);
      const tall = Math.ceil(rows.length / Math.max(count, 1));
      const columns = Array.from({ length: count }, (_, i) => rows.slice(i * tall, (i + 1) * tall));
      // Each column is two stacks side by side, keys and what they do, one
      // line a row, so the two stay level.
      return h
        .panel(
          toggle,
          h.key().chord("escape").on("press", KeysMessage.Close()),
          h
            .row(
              columns.map((column) =>
                h
                  .row(
                    h.stack(column.map((row) => h.text(row.keys).role("muted"))).gap(2),
                    h.stack(column.map((row) => h.text(row.description))).gap(2),
                  )
                  .gap(12),
              ),
            )
            .gap(32),
          h.button().on("click", KeysMessage.Close()).children("hide keys"),
        )
        .title("keys")
        .gap(10);
    },
  });
};

export default definePlugin({
  id: "command-card",
  provide: [Offers],
  activate: (context) =>
    Effect.gen(function* () {
      const { board, all } = yield* makeOfferBoard;
      const keys = yield* SubscriptionRef.make(false);
      yield* context.view(
        viewFor("command-card", "hud.bottom", "Commands", (canvas) =>
          CommandCard({ actions: canvas.actions, selection: canvas.selection, offers: all, keys }),
        ),
      );
      yield* context.view(
        viewFor("keys", "hud.overlay", "Keys", (canvas) =>
          KeysOverlay({ actions: canvas.actions, keys }),
        ),
      );
      yield* context.provide(Offers, board);
    }),
});
