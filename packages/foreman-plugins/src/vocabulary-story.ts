/**
 * A view that uses every tag of the vocabulary and issues every canvas
 * Command, so that a test can send each tag and each Command across the wire.
 * The canvas's fixture `tests/fixtures/plugin-vocabulary.json` is this view's
 * frames (see `vocabulary-story.test.ts`).
 *
 * - typing in the input echoes into the text;
 * - Enter in the input issues `FocusTerminal` for the address typed;
 * - choosing a row of the list issues `Attach` for that row's address;
 * - the button issues `PanTo`, then `Select` for a task;
 * - typing in the textarea and choosing in the select move the Model;
 * - a chip, a meter, a dot and a line show the HUD's widgets, and a click on
 *   the line counts in the Model.
 */
import { Schema } from "effect";
import * as UiSchema from "effect/ui/UiSchema";
import { FocusTerminal, Attach, PanTo, Select } from "./views.ts";
import { component } from "./vocabulary.ts";

export const addresses = ["term-1", "term-2"] as const;

const Message = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Submitted: { value: Schema.String },
  Selected: { index: Schema.Int },
  Panned: {},
  Noted: { value: Schema.String },
  Chose: { index: Schema.Int },
  Lined: {},
});

export const Story = component({
  name: "Story",
  props: Schema.Struct({}),
  model: Schema.Struct({
    draft: Schema.String,
    picked: Schema.NullOr(Schema.Int),
    notes: Schema.String,
    chosen: Schema.NullOr(Schema.Int),
    lined: Schema.Int,
  }),
  message: Message,
  events: Schema.Never,
}).make({
  init: () => ({ draft: "", picked: null, notes: "", chosen: null, lined: 0 }),
  update: ($, message) =>
    Message.match(message, {
      Typed: ({ value }) => $.evolve({ draft: value }),
      Submitted: ({ value }) => $.run(FocusTerminal.make({ address: value })),
      Selected: ({ index }) =>
        $.evolve({ picked: index }).run(Attach.make({ address: addresses[index] ?? "" })),
      Panned: () =>
        $.run(PanTo.make({ project: "demo" })).run(
          Select.make({ selection: { _tag: "Task", id: "ts-1", project: "demo" } }),
        ),
      Noted: ({ value }) => $.evolve({ notes: value }),
      Chose: ({ index }) => $.evolve({ chosen: index }),
      Lined: () => $.evolve({ lined: $.model.lined + 1 }),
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
        h
          .textarea()
          .value(model.notes)
          .placeholder("notes")
          .on("change", (event) => Message.Noted({ value: event.value })),
        h
          .select()
          .options(addresses.map((address) => address))
          .selected(model.chosen)
          .on("select", (event) => Message.Chose({ index: event.index })),
        h.chip().role("status_done").children("review on"),
        h.meter().label("ram").value(0.4).figure("6.3/15.4 GB").wide(true),
        h.meter().label("opencode").value(null).figure("no usage endpoint"),
        h.dot().role("status_blocked").tip("blocked"),
        h
          .line()
          .mark("status_blocked")
          .word("demo", "muted")
          .text(`asks whether to go on (${model.lined})`)
          .figure("34m")
          .on("click", Message.Lined()),
      )
      .title("story")
      .gap(2),
});
