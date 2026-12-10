/**
 * What the command palette can run and find: one entry per command a plugin
 * offers, per project and terminal on the floor, and per open task. Pure: the
 * view feeds each source in and asks `search` for the rows to show.
 */
import { Schema } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { CanvasAction } from "../../src/contract.ts";
import type { FloorView, RegisteredCommand } from "../../src/plugin-api.ts";

/** What choosing an entry does. */
export const Action = Schema.Union([
  /** Fly to a terminal's card and give it the keyboard. */
  Schema.TaggedStruct("Focus", { address: Schema.String }),
  /** Fly to a project's box. */
  Schema.TaggedStruct("Pan", { project: Schema.String }),
  /** Run a plugin's command, named `plugin/id`. */
  Schema.TaggedStruct("Run", { key: Schema.String }),
  /** Run the canvas's keymap action `name`, as its key would. */
  Schema.TaggedStruct("Act", { name: Schema.String }),
]);
export type Action = typeof Action.Type;

export const Entry = Schema.Struct({
  kind: Schema.Literals(["command", "project", "terminal", "task"]),
  /** The row's text; `search` matches the query against it. */
  label: Schema.String,
  action: Action,
});
export type Entry = typeof Entry.Type;

/** The key a command is run by: its plugin and its id. */
export const commandKey = (command: Pick<RegisteredCommand, "plugin" | "id">): string =>
  `${command.plugin}/${command.id}`;

export const commandEntries = (
  commands: ReadonlyArray<Pick<RegisteredCommand, "plugin" | "id" | "title">>,
): ReadonlyArray<Entry> =>
  commands.map((command) => ({
    kind: "command",
    label: command.title,
    action: { _tag: "Run", key: commandKey(command) },
  }));

/**
 * One row per keymap action the canvas answers, labelled with its keys. The
 * prefix alone does nothing and a mouse gesture is not run by name, so neither has a row.
 */
export const actionEntries = (actions: ReadonlyArray<CanvasAction>): ReadonlyArray<Entry> =>
  actions
    .filter((action) => action.name !== "prefix" && action.applies !== "mouse")
    .map((action): Entry => ({
      kind: "command",
      label:
        action.keys.length === 0
          ? action.description
          : `${action.description} (${action.keys.join(" / ")})`,
      action: { _tag: "Act", name: action.name },
    }));

/** A project's box, then each terminal card, as the canvas draws them. */
export const floorEntries = (floor: FloorView): ReadonlyArray<Entry> => [
  ...floor.projects.map((project): Entry => ({
    kind: "project",
    label: `project ${project.name}`,
    action: { _tag: "Pan", project: project.name },
  })),
  ...floor.cards.map((card): Entry => ({
    kind: "terminal",
    label: `terminal ${card.title} (${card.project}) ${card.address}`,
    action: { _tag: "Focus", address: card.address },
  })),
];

/**
 * The tasks that have not landed. A task with a live agent goes to its
 * terminal's card; any other goes to its project's box.
 */
export const taskEntries = (view: FactoryView): ReadonlyArray<Entry> =>
  view.boxes.flatMap((box) =>
    box.tokens
      .filter((token) => token.state !== "landed")
      .map((token): Entry => ({
        kind: "task",
        label: `task ${token.key} ${token.label} (${token.project})`,
        action:
          token.terminal === null
            ? { _tag: "Pan", project: token.project }
            : { _tag: "Focus", address: token.terminal },
      })),
  );

/** The most rows the palette shows. */
export const LIMIT = 12;

/**
 * The entries whose label holds every word of `query` (any case), best first:
 * a label that starts with the first word, then the order the sources came in.
 * An empty query lists the entries as they are. At most `limit` come back.
 */
export const search = (
  entries: ReadonlyArray<Entry>,
  query: string,
  limit = LIMIT,
): ReadonlyArray<Entry> => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const first = words[0];
  const hits = entries.flatMap((entry, order) => {
    const label = entry.label.toLowerCase();
    if (!words.every((word) => label.includes(word))) return [];
    return [{ entry, order, early: first !== undefined && label.startsWith(first) ? 0 : 1 }];
  });
  return hits
    .toSorted((a, b) => a.early - b.early || a.order - b.order)
    .slice(0, limit)
    .map((hit) => hit.entry);
};
