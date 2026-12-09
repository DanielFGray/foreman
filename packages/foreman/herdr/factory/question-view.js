// The card of a question an agent waits on: its text, one button per option,
// and a button that shows the terminal for what a click cannot answer.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { button, card } from "./parts.js";

// `entry` is { ask, sent } from the floor's cache. `on.answer(index, cx)`
// picks an option, which the screen may refuse (`refusal` in `question.js`);
// `on.open()` shows the terminal.
export const questionCard = (t, id, entry, on) =>
  card(t, id)
    .flex()
    .flex_col()
    .gap(4)
    .p(8)
    .border_color(t.blocked)
    .child(div().text_color(t.muted).text_size(11).child("question"))
    .child(div().child(entry.ask.question))
    .when(entry.sent !== undefined, (el) =>
      el.child(div().text_color(t.muted).child(`sent: ${entry.sent}`)),
    )
    .when(entry.sent === undefined, (el) =>
      el.child(
        v_flex()
          .gap(3)
          .children(
            entry.ask.options.map((label, index) =>
              button(t, `${id}-opt-${index}`, label, (cx) => on.answer(index, cx)),
            ),
          ),
      ),
    )
    .child(h_flex().child(button(t, `${id}-open`, "open terminal", () => on.open())));
