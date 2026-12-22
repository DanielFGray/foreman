/**
 * dashboard: one card per project with tasks, in the left dock: a status light,
 * its task count, a belt of its steps with the tasks at each, its terminals,
 * and what needs the operator.
 *
 * It reads foreman's factory reading (the `Factory` service), so it is active
 * only while foreman's connection is up. A click on a project selects it, so
 * the command card offers its actions and the tasks panel shows its tasks. The
 * rules that make a card are in `./card.ts`, the same ones the herdr floor uses
 * (packages/foreman-herdr/factory/card.js).
 */
import { Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { definePlugin } from "trellis";
import { component, panel, Panels } from "trellis/panels";
import type { Tags } from "trellis/panels/vocabulary";
import { Factory } from "../../src/foreman-client.ts";
import { taskRole } from "../../src/roles.ts";
import { Selection, selectOn, type Selected } from "../../src/selection.ts";
import { type Card, cardOf, LIGHT_ROLE, LIGHT_TEXT, LIGHTS } from "./card.ts";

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
  light: Schema.Literals(LIGHTS),
  /** The light's colour role. */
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
      role: step.lead === null ? "muted" : taskRole(step.lead),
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
  Updated: { cards: Schema.Array(ProjectCard) },
  Clicked: { project: Schema.String },
});

/** Every project's card, from the readings of `factory`; a click sets `selection`. */
export const Dashboard = (factory: Stream.Stream<FactoryView>, selection: Selected) => {
  const Select = selectOn(selection);
  return component({
    name: "Dashboard",
    props: Schema.Struct({}),
    model: Schema.Struct({ cards: Schema.Array(ProjectCard) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ cards: [] }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ cards }) => ({ cards }),
        Clicked: ({ project }) =>
          $.run(Select.make({ selection: { _tag: "Project", name: project } })),
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        factory.pipe(
          Stream.map((view) =>
            Message.Updated({
              cards: projectsOf(view).flatMap((project) => cardFor(view, project) ?? []),
            }),
          ),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .panel(model.cards.map((card) => cardView(h, card)))
        .title("projects")
        .gap(12),
  });
};

const cardView = (h: Tags<typeof Message.Type>, card: ProjectCard) => {
  // The project's terminals, what needs the operator, and the cpu it takes. A
  // terminal is muted: the reading says how much it holds, not what it does.
  const facts = [
    ...card.hands.map((hand) =>
      h.text([hand.address, hand.ram].filter((part) => part !== "").join(" ")).role("muted"),
    ),
    ...(card.needsYou > 0 ? [h.text(`${card.needsYou} need you`).role("status_blocked")] : []),
    ...(card.stuck > 0 ? [h.text(`${card.stuck} stuck`).role("status_blocked")] : []),
    ...(card.cpu === "" ? [] : [h.text(card.cpu).role("muted")]),
  ];
  return h
    .stack(
      h
        .row(
          h.dot().role(card.lightRole).tip(LIGHT_TEXT[card.light]),
          h
            .button()
            .on("click", Message.Clicked({ project: card.project }))
            .children(card.project),
          h.text(`${card.tasks} task${card.tasks === 1 ? "" : "s"}`).role("muted"),
          card.ram === "" ? null : h.text(card.ram).role("muted"),
        )
        .gap(8),
      // Each step's count wears the colour of its tasks' state.
      card.steps.length === 0
        ? null
        : h
            .flow(
              card.steps.map((step) =>
                h
                  .row(h.text(String(step.count)).role(step.role), h.text(step.id).role("muted"))
                  .gap(4),
              ),
            )
            .gap(10),
      facts.length === 0 ? null : h.flow(facts).gap(10),
    )
    .gap(4);
};

export default definePlugin({
  id: "dashboard",
  inject: { factory: Factory, selection: Selection, panels: Panels },
  activate: ({ factory, selection, panels }) =>
    panels.add(
      panel({ name: "projects", slot: "left", title: "Projects" }, Dashboard(factory, selection)),
    ),
});
