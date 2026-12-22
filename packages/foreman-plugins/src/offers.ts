/**
 * The actions plugins offer for what the operator selected. The command card is
 * the one place actions live: a panel shows facts, offers its actions here, and
 * the card draws a button for each. The `command-card` plugin provides the
 * `Offers` service, so a plugin that offers actions waits while no card is
 * loaded.
 *
 * A plugin is asked only about the thing that is selected. A fleet has
 * thousands of tasks, and the program that runs the plugins also serves
 * terminals, so nothing builds the actions of all of them.
 */
import { Effect, Option, Stream } from "effect";
import { service, type Contributions } from "trellis";
import type { Selectable } from "./selection.ts";

/** One action a plugin offers for the selected thing. */
export interface Offer {
  /** Unique among every plugin's offers: the plugin's id and the action. */
  readonly key: string;
  readonly label: string;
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

/** What a run offer answers: the line the card shows, and the address of a terminal to open on the page that asked. */
export interface OfferDone {
  readonly note: string;
  readonly terminal: Option.Option<string>;
}

/** An offer that ran and opens no terminal. */
export const said = (note: string): OfferDone => ({ note, terminal: Option.none() });

/** What a plugin offers for `selected`, at each change; nothing for a thing it has no actions on. */
export type OffersFor = (selected: Selectable) => Stream.Stream<ReadonlyArray<Offer>>;

/** Add what a plugin offers; it is offered until the calling scope closes. */
export const Offers = service<Contributions<OffersFor>>("foreman/Offers");

/** Every plugin's offers for `selected`. A plugin that has not answered, or that broke, holds back no other. */
export const offersFor = (
  sources: Contributions<OffersFor>["changes"],
  selected: Selectable,
): Stream.Stream<ReadonlyArray<Offer>> =>
  sources.pipe(
    Stream.switchMap((all) =>
      all.length === 0
        ? Stream.succeed<ReadonlyArray<Offer>>([])
        : Stream.zipLatestAll(
            ...all.map(({ owner, value }) =>
              value(selected).pipe(
                Stream.catchCause((cause) =>
                  Stream.fromEffectDrain(
                    Effect.logWarning(`plugin '${owner.id}' stopped offering actions`, cause),
                  ),
                ),
                Stream.prepend<ReadonlyArray<Offer>>([[]]),
              ),
            ),
          ).pipe(Stream.map((lists) => lists.flat())),
    ),
  );
