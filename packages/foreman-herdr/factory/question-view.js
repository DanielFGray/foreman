// The card of what an agent waits on: its text, one button per option (an
// answer, an approval choice, or Continue), and a button that shows the
// terminal for what a click cannot answer.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { button, card } from "./parts.js";

const TITLE = { question: "question", permission: "approval", stopped: "stopped" };

// `entry` is { ask, sent, delivery, lost } from the floor's cache. `sent` is
// { label, index, at }; `delivery` is "undelivered" once the agent did not
// react (red, with Retry); `lost` is a label whose answer never arrived in
// time. `on.answer(index, cx)` picks an option, which the screen may refuse
// (`refusal` in `question.js`); `on.open()` shows the terminal.
export const questionCard = (t, id, entry, on) => {
  const failed = entry.sent !== undefined && entry.delivery === "undelivered";
  return card(t, id)
    .flex()
    .flex_col()
    .gap(4)
    .p(8)
    .border_color(t.blocked)
    .child(
      div()
        .text_color(failed ? t.blocked : t.muted)
        .text_size(11)
        .child(failed ? "not delivered" : TITLE[entry.ask.kind]),
    )
    .child(div().child(entry.ask.question))
    .when(entry.lost !== undefined, (el) =>
      el.child(div().text_color(t.blocked).child(`not delivered: ${entry.lost}`)),
    )
    .when(entry.sent !== undefined && !failed, (el) =>
      el.child(div().text_color(t.muted).child(`sent: ${entry.sent.label}`)),
    )
    .when(failed, (el) =>
      el.child(
        h_flex()
          .gap(4)
          .child(div().text_color(t.blocked).child(`${entry.sent.label} did not arrive`))
          .child(
            button(t, `${id}-retry`, "Retry", (cx) => on.answer(entry.sent.index, cx), {
              kind: "danger",
              armed: true,
            }),
          ),
      ),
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
};
