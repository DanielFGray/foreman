/**
 * dashboard: one card per project, standing at that project's place on the
 * canvas floor. It is the factory floor the herdr mod draws, with the canvas
 * as its home: a status light per project, its task count, and a belt of its
 * steps with the tasks at each.
 *
 * It reads foreman's factory reading (the `Factory` service), so it is active
 * only while the plugin host is connected to `foreman serve`.
 *
 * A click on a project flies the camera to it (`PanTo`), as the herdr floor's
 * card does. The rules that make the card are in `./card.ts`, the same ones
 * the herdr floor uses (packages/foreman-herdr/factory/card.js).
 *
 * The card is in a world slot, not a HUD slot: the canvas epic's rule says
 * anything about one project is drawn in the world at that place, and
 * anything about the whole fleet is fixed on screen. A project card is about
 * one project, so it stands on the floor where the project is, and the camera
 * carries it.
 */
import { Effect, Exit, Schema, Stream } from "effect";
import * as Scope from "effect/Scope";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanTo, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { type Card, cardOf, LIGHT_ROLE, STATE_ROLE } from "./card.ts";

/**
 * One terminal of a project, as a chip on its card.
 *
 * The chip says what the power reading knows: the address, the RAM it holds
 * and the cpu it takes. A terminal's state and name live in the herdr pane,
 * which the reading does not carry, so the chip does not claim them.
 */
export const Hand = Schema.Struct({
  address: Schema.String,
  task: Schema.NullOr(Schema.String),
  ram: Schema.String,
  cpu: Schema.String,
});
export type Hand = typeof Hand.Type;

/** The card of a project, as the panel shows it. */
export const ProjectCard = Schema.Struct({
  project: Schema.String,
  light: Schema.String,
  /** The light's colour role, in the canvas's theme. */
  lightRole: Schema.String,
  tasks: Schema.Int,
  /** One step: its count, its name, and the colour role the count wears. */
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      count: Schema.Int,
      role: Schema.String,
      first: Schema.NullOr(Schema.String),
    }),
  ),
  /** "3 need you", "2 stuck", or empty when nothing needs the operator. */
  needsYou: Schema.Int,
  stuck: Schema.Int,
  /** The RAM the project holds, in words ("1.2G"), or empty. */
  ram: Schema.String,
  /** The share of the machine's cpu the project takes ("12% cpu"), or empty. */
  cpu: Schema.String,
  /** The project's terminals, as chips. */
  hands: Schema.Array(Hand),
});
export type ProjectCard = typeof ProjectCard.Type;

/**
 * The card of one project, from the reading. A project with no tasks is left
 * out: the floor draws an idle project as a tile, and the dashboard is about
 * the work.
 */
export const cardFor = (view: FactoryView, project: string): ProjectCard | null => {
  const box = view.boxes.find((one) => one.project === project);
  if (box === undefined) return null;
  const card: Card = cardOf(box, null, view.power);
  return {
    project: card.project,
    light: card.light,
    lightRole: LIGHT_ROLE[card.light],
    tasks: card.tasks,
    steps: card.steps.map((step) => ({
      id: step.id,
      count: step.count,
      role: step.lead === null ? "muted" : (STATE_ROLE[step.lead] ?? "muted"),
      first: step.first,
    })),
    needsYou: card.attention.needsYou,
    stuck: card.attention.stuck,
    ram: card.ram,
    cpu: card.cpu,
    hands: card.hands,
  };
};

/** The projects the reading shows, by name. */
export const projectsOf = (view: FactoryView): ReadonlyArray<string> =>
  view.boxes.filter((box) => box.tokens.length > 0).map((box) => box.project);

const Message = UiSchema.TaggedEnum({
  Updated: { card: Schema.NullOr(ProjectCard) },
  Clicked: { project: Schema.String },
});

/** The card of one project, in the slot of that project's place on the floor. */
export const ProjectCardView = (project: string, factory: Stream.Stream<FactoryView>) =>
  component({
    name: "ProjectCard",
    props: Schema.Struct({}),
    model: Schema.Struct({ card: Schema.NullOr(ProjectCard) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ card: null }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ card }) => ({ card }),
        Clicked: ({ project }) => $.run(PanTo.make({ project })),
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        factory.pipe(
          Stream.map((view) => Message.Updated({ card: cardFor(view, project) })),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const card = model.card;
      if (card === null) return h.stack();
      return h
        .stack()
        .children(
          // The header: the light, the project's name, its task count and the
          // RAM it holds. The name is a button: a click flies the camera to
          // the project. A button holds text, not elements, so the rest of
          // the header stands beside it.
          h.row().children([
            h.text("●").role(card.lightRole),
            h
              .button()
              .on("click", Message.Clicked({ project: card.project }))
              .children(card.project),
            h.text(`${card.tasks} task${card.tasks === 1 ? "" : "s"}`).role("muted"),
            ...(card.ram === "" ? [] : [h.text(card.ram).role("muted")]),
          ]),
          // The steps: each count in the colour of its tasks' state, the
          // step's name beside it.
          h
            .row()
            .children(
              card.steps.flatMap((step) => [
                h.text(String(step.count)).role(step.role),
                h.text(step.id).role("muted"),
              ]),
            ),
          // The project's terminals, what needs the operator, and the cpu it
          // takes: one row, as the herdr floor's card has. A terminal chip
          // wears the muted colour: the reading says how much it holds, not
          // what it is doing.
          h
            .row()
            .children([
              ...card.hands.flatMap((hand) => [
                h.text(hand.address).role("muted"),
                ...(hand.ram === "" ? [] : [h.text(hand.ram).role("muted")]),
              ]),
              ...(card.needsYou > 0
                ? [h.text(`${card.needsYou} need you`).role("status_blocked")]
                : []),
              ...(card.stuck > 0 ? [h.text(`${card.stuck} stuck`).role("status_blocked")] : []),
              ...(card.cpu === "" ? [] : [h.text(card.cpu).role("muted")]),
            ]),
        )
        .gap(4);
    },
  });

/**
 * The slot a project's card stands in: the world's, at that project's place.
 */
export const slotOf = (project: string): `world.project:${string}` => `world.project:${project}`;

export default definePlugin({
  id: "dashboard",
  inject: { factory: Factory },
  /**
   * One view per project, each in that project's world slot. A project that
   * comes and goes takes its view with it, so the floor shows the projects
   * that are there and no others.
   */
  activate: (context, { factory }) =>
    Effect.gen(function* () {
      const scopes = new Map<string, Scope.Closeable>();
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* Stream.runForEach(factory.pipe(Stream.catchCause(() => Stream.empty)), (view) =>
            Effect.gen(function* () {
              const wanted = new Set(projectsOf(view));
              // A project that is gone takes its card with it.
              for (const [project, scope] of scopes) {
                if (!wanted.has(project)) {
                  yield* Scope.close(scope, Exit.void);
                  scopes.delete(project);
                }
              }
              for (const project of wanted) {
                if (scopes.has(project)) continue;
                const scope = Scope.makeUnsafe();
                scopes.set(project, scope);
                yield* context
                  .view(
                    viewOf(
                      `dashboard/${project}`,
                      slotOf(project),
                      ProjectCardView(project, factory),
                    ),
                  )
                  .pipe(Scope.provide(scope));
              }
            }),
          );
        }),
      );
    }),
});
