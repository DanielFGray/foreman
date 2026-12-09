// The "Getting started" card (`setupOf` in `setup.js`): one block per failing
// fleet-level check, with the problem, the command that fixes it, and a button
// for the one the floor can fix itself. It has the shape of a project's card
// (`card-view.js`); its lines are text, not boxes, since a card holds no cards.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { CARD_WIDTH } from "./card-view.js";
import { button, card } from "./parts.js";

// `on.copy(text, cx)` puts a command on the clipboard; `on.call(tag, cx)` sends a contract call.
export const setupView = (t, setup, z, on) =>
  card(t, "setup")
    .flex()
    .flex_col()
    .flex_none()
    .w(CARD_WIDTH * z)
    .gap(6 * z)
    .p(8 * z)
    .text_size(11 * z)
    .border_color(t.idle)
    .child(
      h_flex()
        .items_center()
        .gap(8 * z)
        .text_size(12 * z)
        .child(div().size(8 * z).rounded(8 * z).flex_none().border(1).border_color(t.muted))
        .child(div().font_semibold().child("Getting started"))
        .child(div().text_color(t.muted).child("foreman cannot dispatch yet")),
    )
    .children(setup.lines.map((line) => lineView(t, line, z, on)));

const lineView = (t, line, z, on) =>
  v_flex()
    .id(`setup-${line.name}`)
    .gap(2 * z)
    .child(
      h_flex()
        .flex_wrap()
        .items_center()
        .gap(6 * z)
        .child(div().font_semibold().child(line.name))
        .child(div().text_color(t.muted).child(line.detail))
        .when(line.button !== null, (el) =>
          el.child(button(t, `setup-act-${line.name}`, line.button.label, (cx) => on.call(line.button.call, cx))),
        ),
    )
    .when(line.fix !== null, (el) =>
      el.child(
        h_flex()
          .items_center()
          .gap(6 * z)
          .child(div().flex_1().min_w(0).text_color(t.muted).child(line.fix))
          .child(button(t, `setup-copy-${line.name}`, "copy", (cx) => on.copy(line.fix, cx))),
      ),
    );
