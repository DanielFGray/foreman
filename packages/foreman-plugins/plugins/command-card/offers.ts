/**
 * The actions other plugins offer for what the operator selected. The command
 * card is the one place actions live: a panel shows facts and offers its
 * actions here, and the card draws a button for each offer whose target is the
 * selection. `command-card` provides the `Offers` service, so a plugin that
 * offers actions waits while no card is loaded.
 */
import { Effect, Scope, Stream, SubscriptionRef } from "effect";
import type { CanvasCommand, Selectable } from "../../src/contract.ts";
import { pluginService } from "../../src/plugin-host.ts";

/** One action a plugin offers for one selectable thing. */
export interface Offer {
  /** Unique among every plugin's offers: the plugin's id, the target and the action. */
  readonly key: string;
  readonly label: string;
  readonly target: Selectable;
  /** Ends or discards work: the first click arms the button, the second runs it. */
  readonly confirm: boolean;
  /** The operator's notes are part of the action; the card shows a notes field. */
  readonly needsNotes: boolean;
  /** Greyed: the offer is shown so the operator sees it exists, and a click does nothing. */
  readonly disabled: boolean;
  /**
   * Looks at the world when the button is first pressed: a line asks for a second click
   * (the card shows it), and null runs the action at once. Absent for an offer that never asks.
   */
  readonly warn?: Effect.Effect<string | null, string>;
  /** Runs the action with the operator's notes; fails with the line the card shows. */
  readonly run: (notes: string) => Effect.Effect<OfferDone, string>;
}

/** What a run offer answers: the line the card shows, and what to ask of the canvas next. */
export interface OfferDone {
  readonly note: string;
  /** Asked of the client that drew the card, such as `Attach` for a terminal the action started. */
  readonly then: CanvasCommand | null;
}

/** An offer that ran and asks the canvas for nothing more. */
export const said = (note: string): OfferDone => ({ note, then: null });

export interface OfferBoard {
  /** Offer what `offers` names, at each change, until the calling scope closes. */
  readonly offer: (
    offers: Stream.Stream<ReadonlyArray<Offer>>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export const Offers = pluginService<OfferBoard>("command-card/Offers");

/** Whether an offer on `target` is for `selection`. */
export const isFor = (target: Selectable, selection: Selectable | null): boolean => {
  if (selection === null) return false;
  switch (target._tag) {
    case "Card":
      return selection._tag === "Card" && selection.address === target.address;
    case "Task":
      return selection._tag === "Task" && selection.id === target.id;
    case "Project":
      return selection._tag === "Project" && selection.name === target.name;
  }
};

/** A board and every offer on it, at once and at each change. */
export const makeOfferBoard = Effect.gen(function* () {
  const sources = yield* SubscriptionRef.make<ReadonlyMap<number, ReadonlyArray<Offer>>>(new Map());
  let next = 0;
  const board: OfferBoard = {
    offer: (offers) =>
      Effect.gen(function* () {
        const id = next++;
        yield* Effect.addFinalizer(() =>
          SubscriptionRef.update(sources, (all) => {
            const rest = new Map(all);
            rest.delete(id);
            return rest;
          }),
        );
        yield* offers.pipe(
          Stream.runForEach((current) =>
            SubscriptionRef.update(sources, (all) => new Map(all).set(id, current)),
          ),
          Effect.catchCause(() => Effect.void),
          Effect.forkScoped,
        );
      }),
  };
  const all: Stream.Stream<ReadonlyArray<Offer>> = SubscriptionRef.changes(sources).pipe(
    Stream.map((by) => [...by.values()].flat()),
  );
  return { board, all };
});
