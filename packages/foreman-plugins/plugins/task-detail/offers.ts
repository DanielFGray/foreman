/**
 * The actions on a task, as command-card offers. A running task's row actions
 * (kill, reject, intervene) are one button per action its token's row names, run
 * as a `TaskAction` call. Any task, running or not, has its status moves and
 * its dispatch, which are the tracker's writes: `statusOffers`.
 */
import { Effect, Option, Schema } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { movesFrom, type TaskBoard } from "foreman/task-board";
import type { Support } from "foreman/tracker";
import { RowAction } from "foreman/ui-contract";
import { INTERVENTIONS } from "foreman/view-names";
import type { Graph, TaskActionRunner } from "../../src/foreman-client.ts";
import { said, type Offer } from "../command-card/offers.ts";

/** One row action, as the herdr floor's action chips offer it. */
export interface Choice {
  readonly label: string;
  /** Ends or discards work: the first click arms the button, the second sends. */
  readonly confirm: boolean;
  /** The operator's note is part of the action, when it takes one. */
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
export const choicesOf = (names: ReadonlyArray<string>, hold?: string): ReadonlyArray<Choice> =>
  names.flatMap((name): ReadonlyArray<Choice> => {
    if (name === "approve" || name === "return") {
      return hold === undefined
        ? []
        : [
            {
              label: name,
              confirm: true,
              needsNotes: false,
              action: () => decode({ _tag: name, hold }),
            },
          ];
    }
    if (name === "intervene") {
      return INTERVENTIONS.map((how) => ({
        label: `intervene: ${how}`,
        confirm: false,
        needsNotes: false,
        action: () => decode({ _tag: "intervene", how }),
      }));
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
 * The command-card offers of every token on the floor, and of the alerts whose
 * actions no token carries: a protected hold, and an overrule of a closed
 * question. One per row action, run as a `TaskAction` call through `runner`.
 */
export const offersOf = (view: FactoryView, runner: TaskActionRunner): ReadonlyArray<Offer> => {
  const offers = (id: string, project: string, names: ReadonlyArray<string>, hold?: string) =>
    choicesOf(names, hold).map((choice): Offer => ({
      key: `task-detail:${id}:${choice.label}${hold === undefined ? "" : `:${hold}`}`,
      label: choice.label,
      target: { _tag: "Task", id, project },
      confirm: choice.confirm,
      needsNotes: choice.needsNotes,
      disabled: false,
      run: (notes) =>
        Option.match(choice.action(notes), {
          onNone: () => Effect.fail(`${choice.label} needs notes`),
          onSome: (action) =>
            runner.run(id, action).pipe(
              Effect.as(said(`${choice.label} ${id}`)),
              Effect.mapError((error) => error.message),
            ),
        }),
    }));
  return [
    ...view.boxes.flatMap((box) =>
      box.tokens.flatMap((token) => offers(token.key, token.project, token.actions)),
    ),
    ...view.alerts.flatMap(({ scope, key, project, actions, protectedHold }) =>
      key !== null &&
      project !== null &&
      (protectedHold !== undefined || (scope !== "task" && actions.includes("overrule")))
        ? offers(key, project, actions, protectedHold)
        : [],
    ),
  ];
};

/** What the status offers write through: the tracker's moves, and the operator's dispatch. */
export type StatusBoard = Pick<TaskBoard["Service"], "move" | "dispatch" | "hold">;

/**
 * The status offers of every task in `graph`: one button per move its status
 * allows, greyed where its project's tracker (`supports`) cannot make it, and a
 * dispatch for a queued task. A dispatch past a step the policy holds asks
 * for a second click and says what it holds.
 */
export const statusOffers = (
  graph: typeof Graph.Type,
  supports: ReadonlyMap<string, Support>,
  board: StatusBoard,
): ReadonlyArray<Offer> =>
  graph.flatMap((task) => {
    const target = { _tag: "Task", id: task.id, project: task.project } as const;
    const moves = movesFrom(task.status).map((move): Offer => ({
      key: `task-detail:${task.id}:status:${move}`,
      label: `status: ${move}`,
      target,
      confirm: false,
      needsNotes: false,
      disabled: supports.get(task.project)?.moves.includes(move) !== true,
      run: () =>
        board.move(task.id, move).pipe(
          Effect.as(said(`${task.id}: ${move}`)),
          Effect.mapError((error) => error.message),
        ),
    }));
    if (task.status !== "open") return moves;
    const dispatch: Offer = {
      key: `task-detail:${task.id}:dispatch`,
      label: "dispatch",
      target,
      confirm: false,
      needsNotes: false,
      disabled: false,
      warn: board.hold(task.id).pipe(
        Effect.map((hold) =>
          Option.match(hold, { onNone: () => null, onSome: (held) => `${held}; dispatch anyway?` }),
        ),
        Effect.mapError((error) => error.message),
      ),
      run: () =>
        board.dispatch(task.id).pipe(
          Effect.map(({ rung }) => said(`dispatched ${task.id} on ${rung}`)),
          Effect.mapError((error) => error.message),
        ),
    };
    return [...moves, dispatch];
  });

/**
 * What each project in `graph` supports. A project whose tracker cannot be read
 * supports nothing, so its moves are greyed rather than missing.
 */
export const supportsOf = (
  board: Pick<TaskBoard["Service"], "supports">,
  graph: typeof Graph.Type,
): Effect.Effect<ReadonlyMap<string, Support>> =>
  Effect.forEach([...new Set(graph.map((task) => task.project))], (project) =>
    board.supports(project).pipe(
      Effect.orElseSucceed((): Support => ({ fields: [], moves: [] })),
      Effect.map((support) => [project, support] as const),
    ),
  ).pipe(Effect.map((entries) => new Map(entries)));
