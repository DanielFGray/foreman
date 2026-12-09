// A project's summary card (`cardOf` in `card.js`): header, a belt of counts per
// step, flow, attention and power. A card is CARD_WIDTH wide at zoom 1 so cards
// wrap into a grid.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { button, card, iconButton, tag } from "./parts.js";
import { fade } from "./style.js";

export const CARD_WIDTH = 340;
const STATE_ORDER = ["running", "waiting", "parked", "ended", "idle", "gone"];

// `on` has `say(cx)`, `edit(cx)` (opens the project's pipeline window) and
// `draw(cx)` (the same, for a project with no pipeline); `parts` has the
// elements the floor builds: `badge`, `hands` (the terminal chips, ending in
// the start button), `alert` (each or null); `colour(t, state)` is a token
// state's colour; `dim` fades the card.
export const cardView = (t, data, z, { on, parts, colour, dim }) => {
  const id = data.project;
  return card(t, `card-${id}`)
    .flex()
    .flex_col()
    .flex_none()
    .w(CARD_WIDTH * z)
    .gap(6 * z)
    .p(8 * z)
    .text_size(11 * z)
    .when(data.attention.stuck > 0, (el) => el.border_color(t.blocked))
    .when(data.outside, (el) => el.opacity(0.55))
    .when(dim, (el) => el.opacity(0.3))
    .when(parts.measured !== undefined, (el) => el.on_size_change(parts.measured))
    .on_mouse_down("right", (event, cx) => parts.menu?.(event, cx))
    .child(header(t, data, z, on, parts))
    .when(data.belt !== null, (el) => el.child(belt(t, data.belt, z, colour)))
    .child(status(t, data, z, on, parts));
};

// Everything below the header that is short shares one wrapping row: the
// terminals, the attention tags, the flow, the cpu and the draw button. One
// row each left most of a card's width empty.
const status = (t, data, z, on, parts) =>
  v_flex()
    .gap(2 * z)
    .child(
      h_flex()
        .flex_wrap()
        .items_center()
        .gap(4 * z)
        .when(parts.hands !== null, (el) => el.child(parts.hands))
        .children(attentionTags(t, data.attention, data.undrawn || data.outside))
        .when(data.flow !== null, (el) => el.child(muted(t, flowText(data.flow))))
        .when(powerText(data.power, parts.badge !== null) !== null, (el) =>
          el.child(muted(t, powerText(data.power, parts.badge !== null))),
        )
        .when(data.idle || data.undrawn, (el) =>
          el.child(button(t, `draw-${data.project}`, "draw a pipeline", (cx) => on.draw(cx))),
        ),
    )
    .children(data.holds.map((held) => muted(t, held)))
    .when(data.attention.finding !== null, (el) => el.child(muted(t, data.attention.finding)));

const muted = (t, text) => div().text_color(t.muted).child(text);

// The header's badge already shows the project's memory, so the row adds only
// cpu, and only when the project uses any.
const powerText = (power, badged) => {
  if (power === null) return null;
  const cpu = power.cpu === null || power.cpu === 0 ? null : `${power.cpu}% cpu`;
  if (badged) return cpu;
  return cpu === null ? `${power.text} ram` : `${power.text} ram · ${cpu}`;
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
    .when(!data.outside, (el) =>
      el
        .child(
          iconButton(
            t,
            `say-${data.project}`,
            "message-square",
            "Add work: tell this project's intake agent what needs doing.",
            (cx) => on.say(cx),
          ),
        )
        .child(
          iconButton(
            t,
            `edit-${data.project}`,
            "square-pen",
            "Open the pipeline: its tasks, and editing.",
            (cx) => on.edit(cx),
          ),
        ),
    );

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

const flowText = (flow) => {
  const clears =
    flow.clearsInHours === null
      ? "nothing lands"
      : flow.clearsInHours === 0
        ? "nothing waiting"
        : `clears in ${Number(flow.clearsInHours.toFixed(1))} h`;
  return `${Number(flow.perHour.toFixed(2))}/h landed · ${clears}`;
};

// "nothing needs you" is news only on a project that runs work: a project with
// no pipeline has nothing that could need the operator.
const attentionTags = (t, a, undrawn) => [
  ...(a.needsYou > 0 ? [tag(t, `${a.needsYou} need you`, t.blocked)] : []),
  ...(a.stuck > 0 ? [tag(t, `${a.stuck} stuck`, t.blocked)] : []),
  ...(a.held > 0 ? [tag(t, `${a.held} held`, t.idle)] : []),
  ...(!undrawn && a.needsYou + a.stuck + a.held === 0 ? [tag(t, "nothing needs you")] : []),
];
