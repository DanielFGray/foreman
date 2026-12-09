/**
 * A view that uses every tag of the vocabulary and issues every canvas
 * Command, so that a test can send each tag and each Command across the wire.
 * The canvas's fixture `tests/fixtures/plugin-vocabulary.json` is this view's
 * frames (see `vocabulary-story.test.ts`).
 *
 * - typing in the input echoes into the text;
 * - Enter in the input issues `FocusTerminal` for the address typed;
 * - choosing a row of the list issues `Attach` for that row's address;
 * - the button issues `PanTo`.
 */
import { Schema } from "effect";
import * as UiSchema from "effect/ui/UiSchema";
import { FocusTerminal, Attach, PanTo } from "./views.ts";
import { component } from "./vocabulary.ts";

export const addresses = ["term-1", "term-2"] as const;

const Message = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Submitted: { value: Schema.String },
  Selected: { index: Schema.Int },
  Panned: {},
});

export const Story = component({
  name: "Story",
  props: Schema.Struct({}),
  model: Schema.Struct({
    draft: Schema.String,
    picked: Schema.NullOr(Schema.Int),
  }),
  message: Message,
  events: Schema.Never,
}).make({
  init: () => ({ draft: "", picked: null }),
  update: ($, message) =>
    Message.match(message, {
      Typed: ({ value }) => $.evolve({ draft: value }),
      Submitted: ({ value }) => $.run(FocusTerminal.make({ address: value })),
      Selected: ({ index }) =>
        $.evolve({ picked: index }).run(Attach.make({ address: addresses[index] ?? "" })),
      Panned: () => $.run(PanTo.make({ project: "demo" })),
    }),
  view: (h, model) =>
    h
      .panel(
        h.text(`draft: ${model.draft}`),
        h
          .input()
          .value(model.draft)
          .placeholder("an address")
          .on("change", (event) => Message.Typed({ value: event.value }))
          .on("submit", (event) => Message.Submitted({ value: event.value })),
        h
          .list()
          .items([...addresses])
          .selected(model.picked)
          .on("select", (event) => Message.Selected({ index: event.index })),
        h.terminal().address(addresses[0]),
        h.button().on("click", Message.Panned()).children("pan"),
      )
      .title("story")
      .gap(2),
});
