// The card of a question an agent waits on: its text, one button per option,
// and a button that shows the terminal for what a click cannot answer.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { button, card } from "./parts.js";
import { answerable } from "./question.js";

// `entry` is { pending, sent } from the floor's cache. `on.answer(index, cx)`
// picks an option; `on.open()` shows the terminal.
export const questionCard = (t, id, entry, on) => {
  const one = entry.pending.questions[0];
  const simple = answerable(entry.pending);
  return card(t, id)
    .flex()
    .flex_col()
    .gap(4)
    .p(8)
    .border_color(t.blocked)
    .child(div().text_color(t.muted).text_size(11).child(one.header || "question"))
    .child(div().child(one.question))
    .when(!simple, (el) =>
      el.child(
        div().text_color(t.muted).text_size(11).child("this one is answered in the terminal"),
      ),
    )
    .when(entry.sent !== undefined, (el) =>
      el.child(div().text_color(t.muted).child(`sent: ${entry.sent}`)),
    )
    .when(simple && entry.sent === undefined, (el) =>
      el.child(
        v_flex()
          .gap(3)
          .children(
            one.options.map((option, index) =>
              button(t, `${id}-opt-${index}`, option.label, (cx) => on.answer(index, cx)),
            ),
          ),
      ),
    )
    .child(h_flex().child(button(t, `${id}-open`, "open terminal", () => on.open())));
};
