/**
 * The row actions of every task on the floor, as command-card offers: one
 * button per action a token's row names, run as a `TaskAction` call.
 */
import { Effect, Option, Schema } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { RowAction } from "foreman/ui-contract";
import { INTERVENTIONS } from "foreman/view-names";
import type { TaskActionRunner } from "../../src/foreman-client.ts";
import { said, type Offer } from "../command-card/offers.ts";

/** One row action, as the herdr floor's action chips offer it. */
export interface Choice {
  readonly label: string;
  /** Ends or discards work: the first click arms the button, the second sends. */
  readonly confirm: boolean;
  /** The operator's note is part of the action (`reject`: the findings the author reads). */
  readonly needsNotes: boolean;
  /** The action to send, with the operator's `notes`; none when the notes make it invalid. */
  readonly action: (notes: string) => Option.Option<RowAction>;
}

/** Actions that end or discard work ask for a second click, as on the herdr floor. */
const CONFIRMED = new Set(["cancel", "close", "kill", "complete", "release", "requeue-fresh"]);

const decode = Schema.decodeUnknownOption(RowAction);

/**
 * The buttons a token's action names (`foreman <action> <key>`) give. The
 * mapping is the herdr floor's (`packages/foreman-herdr/factory/actions.js`), and
 * `card.test.ts` checks each action encodes to the JSON that file sends.
 * `intervene` is one button per way and names no rung, so foreman picks it.
 */
export const choicesOf = (names: ReadonlyArray<string>): ReadonlyArray<Choice> =>
  names.flatMap((name): ReadonlyArray<Choice> => {
    if (name === "intervene") {
      return INTERVENTIONS.map((how) => ({
        label: `intervene: ${how}`,
        confirm: false,
        needsNotes: false,
        action: () => decode({ _tag: "intervene", how }),
      }));
    }
    if (name === "reject") {
      return [
        {
          label: name,
          confirm: false,
          needsNotes: true,
          action: (notes) => decode({ _tag: "reject", notes }),
        },
      ];
    }
    const tag = name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    return [
      {
        label: name,
        confirm: CONFIRMED.has(name),
        needsNotes: false,
        action: () =>
          decode(
            tag === "complete"
              ? { _tag: tag, reason: "marked done from the factory floor" }
              : { _tag: tag },
          ),
      },
    ];
  });

/**
 * The command-card offers of every token on the floor: one per row action,
 * run as a `TaskAction` call through `runner`.
 */
export const offersOf = (view: FactoryView, runner: TaskActionRunner): ReadonlyArray<Offer> =>
  view.boxes.flatMap((box) =>
    box.tokens.flatMap((token) =>
      choicesOf(token.actions).map((choice): Offer => ({
        key: `task-detail:${token.key}:${choice.label}`,
        label: choice.label,
        target: { _tag: "Task", id: token.key, project: token.project },
        confirm: choice.confirm,
        needsNotes: choice.needsNotes,
        run: (notes) =>
          Option.match(choice.action(notes), {
            onNone: () => Effect.fail(`${choice.label} needs notes`),
            onSome: (action) =>
              runner.run(token.key, action).pipe(
                Effect.as(said(`${choice.label} ${token.key}`)),
                Effect.mapError((error) => error.message),
              ),
          }),
      })),
    ),
  );
