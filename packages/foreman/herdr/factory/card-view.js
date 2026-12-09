// A project's summary card (`cardOf` in `card.js`): header, a belt of counts per
// step, flow, attention and power. A card is CARD_WIDTH wide at zoom 1 so cards
// wrap into a grid.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { button, card, tag } from "./parts.js";
import { fade } from "./style.js";

export const CARD_WIDTH = 340;
const STATE_ORDER = ["running", "waiting", "parked", "ended", "idle", "gone"];

// `on` has `expand(cx)`, `say(cx)` and `draw(cx)`; `parts` has the elements the floor
// already builds for a line: `badge`, `hands`, `starter`, `alert` (each or
// null); `colour(t, state)` is a token state's colour; `dim` fades the card.
export const cardView = (t, data, z, { on, parts, colour, dim }) => {
  const id = data.project;
  return card(t, `line-${id}`)
    .flex()
    .flex_col()
    .flex_none()
    .w(CARD_WIDTH * z)
    .gap(6 * z)
    .p(8 * z)
    .text_size(11 * z)
    .when(data.attention.stuck > 0, (el) => el.border_color(t.blocked))
    .when(dim, (el) => el.opacity(0.3))
    .when(parts.measured !== undefined, (el) => el.on_size_change(parts.measured))
    .on_mouse_down("right", (event, cx) => parts.menu?.(event, cx))
    .child(header(t, data, z, on, parts))
    .when(data.belt !== null, (el) => el.child(belt(t, data.belt, z, colour)))
    .when(data.flow !== null, (el) => el.child(flowRow(t, data.flow)))
    .child(attention(t, data.attention, z))
    .when(data.power !== null, (el) =>
      el.child(
        div()
          .text_color(t.muted)
          .child(
            `${data.power.text} ram${data.power.cpu === null ? "" : ` · ${data.power.cpu}% cpu`}`,
          ),
      ),
    )
    .when(data.idle || data.undrawn, (el) =>
      el.child(h_flex().child(button(t, `draw-${id}`, "draw a pipeline", (cx) => on.draw(cx)))),
    );
};

const header = (t, data, z, on, parts) =>
  h_flex()
    .flex_wrap()
    .items_center()
    .gap(8 * z)
    .text_size(12 * z)
    .child(div().font_semibold().child(data.project))
    .when(parts.alert !== null, (el) => el.child(parts.alert))
    .child(
      div()
        .text_color(t.muted)
        .child(`${data.tasks} task${data.tasks === 1 ? "" : "s"}`),
    )
    .when(parts.badge !== null, (el) => el.child(parts.badge))
    .child(button(t, `say-${data.project}`, "say", (cx) => on.say(cx)))
    .child(button(t, `expand-${data.project}`, "expand", (cx) => on.expand(cx)))
    .when(parts.starter !== null, (el) => el.child(parts.starter))
    .when(parts.hands !== null, (el) => el.child(parts.hands));

// A step is a bar tinted by its tasks' most common state, over its name and
// count; a step with a backlog gets an edge.
const belt = (t, steps, z, colour) =>
  h_flex()
    .gap(3 * z)
    .children(
      steps.map((step) => {
        const lead = STATE_ORDER.find((state) => step.states[state] > 0);
        const tint = lead === undefined ? t.dim : colour(t, lead);
        return v_flex()
          .id(`belt-${step.id}`)
          .flex_1()
          .min_w(0)
          .gap(1 * z)
          .p(3 * z)
          .rounded(4)
          .bg(step.count === 0 ? fade(t.dim, 0.4) : fade(tint, 0.25))
          .border(1)
          .border_color(step.hot ? t.idle : fade(t.border, 0))
          .tooltip(
            `${step.id}: ${
              step.count === 0
                ? "empty"
                : Object.entries(step.states)
                    .map(([state, n]) => `${n} ${state}`)
                    .join(", ")
            }`,
          )
          .child(
            div()
              .truncate()
              .text_size(9 * z)
              .text_color(t.muted)
              .child(step.id),
          )
          .child(
            div()
              .font_semibold()
              .text_color(step.count === 0 ? t.muted : t.foreground)
              .child(String(step.count)),
          );
      }),
    );

const flowRow = (t, flow) => {
  const clears =
    flow.clearsInHours === null
      ? "nothing lands"
      : flow.clearsInHours === 0
        ? "nothing waiting"
        : `clears in ${Number(flow.clearsInHours.toFixed(1))} h`;
  return div()
    .text_color(t.muted)
    .child(`${Number(flow.perHour.toFixed(2))}/h landed · ${clears}`);
};

const attention = (t, a, z) =>
  v_flex()
    .gap(2 * z)
    .child(
      h_flex()
        .flex_wrap()
        .gap(4 * z)
        .when(a.needsYou > 0, (el) => el.child(tag(t, `${a.needsYou} need you`, t.blocked)))
        .when(a.stuck > 0, (el) => el.child(tag(t, `${a.stuck} stuck`, t.blocked)))
        .when(a.held > 0, (el) => el.child(tag(t, `${a.held} held`, t.idle)))
        .when(a.needsYou + a.stuck + a.held === 0, (el) => el.child(tag(t, "nothing needs you"))),
    )
    .when(a.finding !== null, (el) => el.child(div().text_color(t.muted).child(a.finding)));
