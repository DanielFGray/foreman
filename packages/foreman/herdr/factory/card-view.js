// A project's summary card (`cardOf` in `card.js`): header, one line of counts
// per busy step, then terminals, attention, flow and power. Every project's
// card has this one shape. A card is CARD_WIDTH wide at zoom 1 so cards wrap
// into a grid.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { card, iconButton, tag } from "./parts.js";

export const CARD_WIDTH = 340;
const STATE_ORDER = ["running", "waiting", "parked", "ended", "idle", "gone"];

// `on` has `say(cx)`, `edit(cx)` (opens the project's pipeline window,
// where a project with no pipeline starts one) and `select(key, cx)` (selects a
// task on the floor); `parts` has the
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
    .when(dim, (el) => el.opacity(0.3))
    .when(parts.measured !== undefined, (el) => el.on_size_change(parts.measured))
    .on_mouse_down("right", (event, cx) => parts.menu?.(event, cx))
    .child(header(t, data, z, on, parts))
    .when(data.steps.length > 0, (el) => el.child(stepLine(t, data.steps, z, colour)))
    .child(status(t, data, z, on, parts));
};

// Everything below the header that is short shares one wrapping row: the
// terminals, the attention tags, the flow and the cpu. One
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
        .children(attentionTags(t, data.attention, on))
        .when(data.flow !== null, (el) => el.child(muted(t, flowText(data.flow))))
        .when(powerText(data.power, parts.badge !== null) !== null, (el) =>
          el.child(muted(t, powerText(data.power, parts.badge !== null))),
        ),
    )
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
    .child(light(t, data.light, z))
    .child(div().font_semibold().child(data.project))
    .when(parts.alert !== null, (el) => el.child(parts.alert))
    .when(data.tasks > 0, (el) =>
      el.child(
        div()
          .text_color(t.muted)
          .child(`${data.tasks} task${data.tasks === 1 ? "" : "s"}`),
      ),
    )
    .when(parts.badge !== null, (el) => el.child(parts.badge))
    .child(div().flex_1())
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
      iconButton(t, `edit-${data.project}`, "square-pen", "Open the pipeline: its tasks, and editing.", (cx) =>
        on.edit(cx),
      ),
    );

// The busy steps as one line of text, "11 queued · 2 author": each count in
// the colour of its tasks' most common state, a step with a backlog in bold.
// Text, not a box per step: a card does not hold cards.
const stepLine = (t, steps, z, colour) =>
  h_flex()
    .flex_wrap()
    .items_center()
    .gap(6 * z)
    .children(
      steps.map((step) => {
        const lead = STATE_ORDER.find((state) => step.states[state] > 0);
        return h_flex()
          .id(`step-${step.id}`)
          .gap(3 * z)
          .tooltip(
            `${step.id}: ${Object.entries(step.states)
              .map(([state, n]) => `${n} ${state}`)
              .join(", ")}`,
          )
          .child(
            div()
              .font_semibold()
              .text_color(lead === undefined ? t.foreground : colour(t, lead))
              .child(String(step.count)),
          )
          .child(
            div()
              .text_color(step.hot ? t.idle : t.muted)
              .when(step.hot, (el) => el.font_semibold())
              .child(step.id),
          );
      }),
    );

const LIGHTS = {
  alert: ["blocked", "Something here needs you."],
  working: ["working", "An agent is working."],
  waiting: ["idle", "Tasks are waiting: for a slot, an approval, or the next step."],
  idle: ["dim", "Nothing to do."],
  unbuilt: ["muted", "No pipeline yet: this project takes no task. The pencil opens it to start one."],
};

const light = (t, state, z) => {
  const [colour, tip] = LIGHTS[state];
  // An unbuilt project's light is a hollow ring, like a building not yet placed.
  return div()
    .id(`light-${state}`)
    .size(8 * z)
    .rounded(8 * z)
    .flex_none()
    .when(state === "unbuilt", (el) => el.border(1).border_color(t[colour]))
    .when(state !== "unbuilt", (el) => el.bg(t[colour]))
    .tooltip(tip);
};

// A flow is only drawn when something landed (`cardOf`).
const flowText = (flow) => {
  const landed = `${Number(flow.perHour.toFixed(2))}/h landed`;
  return flow.clearsInHours === 0 || flow.clearsInHours === null
    ? landed
    : `${landed} · clears in ${Number(flow.clearsInHours.toFixed(1))} h`;
};

// Only what needs a look; a card with nothing to say says nothing.
const attentionTags = (t, a, on) => [
  ...(a.needsYou > 0 ? [tag(t, `${a.needsYou} need you`, t.blocked)] : []),
  ...(a.stuck > 0 ? [tag(t, `${a.stuck} stuck`, t.blocked)] : []),
  ...(a.blocked.length > 0 ? [blockedTag(t, a.blocked, on)] : []),
];

// The tasks waiting on other tasks: the tooltip names each and its blockers; a
// click selects the first, so the side panel shows what it waits for.
const blockedTag = (t, blocked, on) =>
  tag(t, `${blocked.length} blocked`, t.idle)
    .id("blocked-tag")
    .cursor_pointer()
    .tooltip(blocked.map((task) => task.text).join("\n"))
    .on_click((_event, cx) => on.select(blocked[0].key, cx));
