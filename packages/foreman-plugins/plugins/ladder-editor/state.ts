/**
 * The ladder editor's pure rules: the rows the list shows, which seat is
 * selected, and the edit each button sends. The panel (`index.ts`) draws what
 * these say and applies an `Edit` through the `LadderEditor` service.
 */
import { Match, Schema } from "effect";
import type { LadderView } from "foreman/ladder-board";
import { RungPlace, rungNameFor } from "foreman/models-board";

/** A rung or a reviewer, by name; the two lists may share a name, so the kind is part of it. */
export const Selection = Schema.Struct({
  kind: Schema.Literals(["rung", "reviewer"]),
  name: Schema.String,
});
export type Selection = typeof Selection.Type;

/**
 * One write the panel can make; each is one method of the `LadderEditor`
 * service. A null `thinking` clears the level, so the harness's own default
 * applies.
 */
export const Edit = Schema.Union([
  Schema.TaggedStruct("SetEnabled", { rung: Schema.String, enabled: Schema.Boolean }),
  Schema.TaggedStruct("SetAuthor", { rung: Schema.String, on: Schema.Boolean }),
  Schema.TaggedStruct("SetRungThinking", {
    rung: Schema.String,
    thinking: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("JoinLevel", { rung: Schema.String, level: Schema.Int }),
  Schema.TaggedStruct("MoveRung", { rung: Schema.String, place: RungPlace }),
  Schema.TaggedStruct("MoveLevel", {
    level: Schema.Int,
    step: Schema.Literals(["cheaper", "dearer"]),
  }),
  Schema.TaggedStruct("AddRung", {
    rung: Schema.String,
    model: Schema.String,
    thinking: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("RemoveRung", { rung: Schema.String }),
  Schema.TaggedStruct("AddReviewer", {
    name: Schema.String,
    model: Schema.String,
    thinking: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("RemoveReviewer", { name: Schema.String }),
  Schema.TaggedStruct("SetReviewerThinking", {
    name: Schema.String,
    thinking: Schema.NullOr(Schema.String),
  }),
]);
export type Edit = typeof Edit.Type;

/** One line of the list; a heading has no selection. */
export interface Row {
  readonly text: string;
  readonly selection: Selection | null;
}

/** The stored level numbers of the ladder, cheapest first. */
export const levelsOf = (view: LadderView): ReadonlyArray<number> => [
  ...new Set(view.rungs.map((rung) => rung.level)),
];

/** The list: a heading per level, cheapest first, with its rungs under it, then the reviewers. */
export const rowsOf = (view: LadderView): ReadonlyArray<Row> => {
  const levels = levelsOf(view);
  return [
    ...levels.flatMap((level, index): ReadonlyArray<Row> => [
      { text: `level ${index + 1}`, selection: null },
      ...view.rungs
        .filter((rung) => rung.level === level)
        .map((rung): Row => ({
          text: `  ${rung.rung}  ${rung.state}  author ${rung.author ? "on" : "off"}  thinking ${rung.thinking ?? "none"}  ${rung.model}`,
          selection: { kind: "rung", name: rung.rung },
        })),
    ]),
    { text: "reviewers", selection: null },
    ...view.reviewers.map((reviewer): Row => ({
      text: `  ${reviewer.name}  thinking ${reviewer.thinking ?? "none"}  ${reviewer.model}`,
      selection: { kind: "reviewer", name: reviewer.name },
    })),
  ];
};

/** The index of `selection` among `rows`, or null when it is not there. */
export const indexOfSelection = (
  rows: ReadonlyArray<Row>,
  selection: Selection | null,
): number | null => {
  const at = rows.findIndex(
    (row) =>
      row.selection !== null &&
      selection !== null &&
      row.selection.kind === selection.kind &&
      row.selection.name === selection.name,
  );
  return at < 0 ? null : at;
};

/** `text` as a thinking level: blank or `none` clears it. */
export const thinkingOf = (text: string): string | null => {
  const level = text.trim();
  return level === "" || level === "none" ? null : level;
};

/** The models a rung or reviewer may name: every model the registry has not retired. */
export const modelNames = (view: LadderView): ReadonlyArray<string> =>
  view.models.filter((model) => !model.retired).map((model) => model.model);

/**
 * The name a new rung takes: the typed one, else the model's id with
 * `rungNameFor`'s suffix when a rung has it already. A reviewer takes the
 * model's id, as `foreman reviewers add` does.
 */
export const newRungName = (view: LadderView, typed: string, model: string): string =>
  typed.trim() === "" ? rungNameFor(model, view.rungs) : typed.trim();

export const newReviewerName = (typed: string, model: string): string =>
  typed.trim() === "" ? model : typed.trim();

/** What the note line says after `edit` was applied. */
export const noteOf = (edit: Edit): string =>
  Match.valueTags(edit, {
    SetEnabled: ({ rung, enabled }) => `${rung}: ${enabled ? "enabled" : "disabled"}`,
    SetAuthor: ({ rung, on }) => `${rung}: author ${on ? "on" : "off"}`,
    SetRungThinking: ({ rung, thinking }) => `${rung}: thinking ${thinking ?? "none"}`,
    JoinLevel: ({ rung }) => `${rung}: joined the level`,
    MoveRung: ({ rung }) => `${rung}: moved to a level of its own`,
    MoveLevel: ({ step }) => `level moved ${step === "cheaper" ? "up" : "down"}`,
    AddRung: ({ rung }) => `added rung ${rung}`,
    RemoveRung: ({ rung }) => `removed rung ${rung}`,
    AddReviewer: ({ name }) => `added reviewer ${name}`,
    RemoveReviewer: ({ name }) => `removed reviewer ${name}`,
    SetReviewerThinking: ({ name, thinking }) => `${name}: thinking ${thinking ?? "none"}`,
  });
