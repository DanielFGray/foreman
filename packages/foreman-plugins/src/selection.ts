/**
 * What the operator has selected: one task or one project, shared by every
 * panel. A row that names a task selects it, and the panels that show or act on
 * a task follow. The `selection` plugin provides it, apart from any panel, so a
 * reload of a panel keeps the selection.
 */
import { Effect, Option, Schema, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { service } from "trellis";

export const Selectable = Schema.Union([
  Schema.TaggedStruct("Task", { id: Schema.String, project: Schema.String }),
  Schema.TaggedStruct("Project", { name: Schema.String }),
]);
export type Selectable = typeof Selectable.Type;

export type Selected = SubscriptionRef.SubscriptionRef<Option.Option<Selectable>>;

export const Selection = service<Selected>("foreman/Selection");

/** The Command that selects something, or with null nothing. Its answer is the change of `selection` itself. */
export const selectOn = (selection: Selected) =>
  Command.make(
    "Select",
    { args: { selection: Schema.NullOr(Selectable) } },
    ({ selection: next }) =>
      SubscriptionRef.set(selection, Option.fromNullOr(next)).pipe(Effect.as(Component.noop)),
  );
