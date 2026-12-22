/**
 * What foreman adds to the program's palette: each project, and each task that
 * has not landed. Pure but for the choice itself, which sets the selection.
 */
import { Effect, Option, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { PaletteEntry } from "trellis/palette";
import type { Selectable, Selected } from "../../src/selection.ts";

/**
 * A project's entry selects the project. A task's selects the task, and opens
 * its agent's terminal while it has one.
 */
export const entriesOf = (view: FactoryView, selection: Selected): ReadonlyArray<PaletteEntry> => {
  const select = (value: Selectable) => SubscriptionRef.set(selection, Option.some(value));
  return [
    ...view.boxes.map(({ project }): PaletteEntry => ({
      name: `project:${project}`,
      title: project,
      detail: "project",
      run: select({ _tag: "Project", name: project }).pipe(Effect.as(Option.none())),
    })),
    ...view.boxes.flatMap((box) =>
      box.tokens
        .filter((token) => token.state !== "landed")
        .map((token): PaletteEntry => ({
          name: `task:${token.key}`,
          title: token.label,
          detail: `task ${token.key} · ${token.project}`,
          run: select({ _tag: "Task", id: token.key, project: token.project }).pipe(
            Effect.as(Option.fromNullOr(token.terminal)),
          ),
        })),
    ),
  ];
};
