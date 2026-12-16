// A project's summary card (`cardOf` in `card.js`): header, one line of counts
// per busy step, then terminals, attention, flow and power. Every project's
// card has this one shape. On the floor overview a card is as wide as the
// floor's columns (`width`), at least CARD_WIDTH at zoom 1.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { card, iconButton, tag } from "./parts.js";

export const CARD_WIDTH = 340;
const STATE_ORDER = ["blocked", "running", "waiting", "parked", "ended", "idle", "gone"];

// `on` has `say(cx)`, `edit(cx)` (opens the project's pipeline window,
// where a project with no pipeline starts one), `tasks(cx)` (opens its Tasks
// window) and `select(key, cx)` (selects a
// task on the floor); `parts` has the
// elements the floor builds: `badge`, `hands` (the terminal chips, ending in
// the start button), `alert` (each or null); `colour(t, state)` is a token
// state's colour; `dim` fades the card.
export const cardView = (t, data, z, { on, parts, colour, dim, mode, task, width }) => {
  const id = data.project;
  return card(t, `card-${id}`)
    .flex()
    .flex_col()
    .flex_none()
    .when(mode === "overview", (el) => el.w(width))
    .when(mode !== "overview", (el) => el.w_full())
    .gap(6 * z)
    .p(8 * z)
    .text_size(11 * z)
    .when(data.attention.stuck > 0, (el) => el.border_color(t.blocked))
    .when(dim, (el) => el.opacity(0.3))
    .when(parts.measured !== undefined, (el) => el.on_size_change(parts.measured))
    .on_mouse_down("right", (event, cx) => parts.menu?.(event, cx))
    .child(header(t, data, z, parts, mode))
    .when(mode !== "compact", (el) =>
      el
        .when(data.steps.length > 0, (row) => row.child(stepLine(t, data.steps, z, colour, on)))
        .when(task !== null, (row) => row.child(taskDetail(t, task)))
        .child(status(t, data, z, parts))
        .child(actions(t, data.project, z, on, parts.hands)),
    );
};

// Everything below the header that is short shares one wrapping row: the
// attention tags, the flow and the cpu. One
// row each left most of a card's width empty.
const status = (t, data, z, parts) =>
  v_flex()
    .gap(2 * z)
    .child(
      h_flex()
        .flex_wrap()
        .items_center()
        .gap(4 * z)
        .children(attentionTags(t, data.attention))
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

const header = (t, data, z, parts, mode) =>
  h_flex()
    .when(mode !== "compact", (el) => el.flex_wrap())
    .items_center()
    .gap(8 * z)
    .text_size(12 * z)
    .child(light(t, data.light, z))
    .child(div().min_w(0).truncate().font_semibold().child(data.project))
    .when(parts.alert !== null, (el) => el.child(parts.alert))
    .when(data.tasks > 0, (el) =>
      el.child(
        div()
          .text_color(t.muted)
          .child(`${data.tasks} task${data.tasks === 1 ? "" : "s"}`),
      ),
    )
    .when(parts.badge !== null, (el) => el.child(parts.badge));

const actions = (t, project, z, on, hands) =>
  h_flex()
    .flex_wrap()
    .items_center()
    .gap(4 * z)
    .when(hands !== null, (el) => el.child(hands))
    .child(
      iconButton(
        t,
        `say-${project}`,
        "message-square",
        "Add work: tell this project's intake agent what needs doing.",
        (cx) => on.say(cx),
      ),
    )
    .child(
      iconButton(
        t,
        `tasks-${project}`,
        "list-tree",
        "Open the tasks: what waits for what, and what is in progress.",
        (cx) => on.tasks(cx),
      ),
    )
    .child(
      iconButton(t, `edit-${project}`, "square-pen", "Open the pipeline: its tasks, and editing.", (cx) =>
        on.edit(cx),
      ),
    );

// The busy steps as one line of text, "11 queued · 2 author": each count in
// the colour of its tasks' most common state, a step with a backlog in bold.
// Text, not a box per step: a card does not hold cards. A click on a step
// selects its first task, so the side panel shows that task.
const stepLine = (t, steps, z, colour, on) =>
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
          .cursor_pointer()
          .tooltip(step.tip)
          .when(step.focused !== undefined, (el) => el.rounded(4).px(4 * z).bg(t.raised).border(1).border_color(t.accent))
          .on_click((_event, cx) => on.select(step.focused ?? step.first, cx))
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

const taskDetail = (t, task) =>
  v_flex()
    .gap(4)
    .child(div().font_semibold().child(task.title))
    .child(muted(t, [task.step, task.model ?? "Model unknown"].filter(Boolean).join(" · ")))
    .when(task.logs.length > 0, (el) =>
      el.child(
        v_flex()
          .p(4)
          .rounded(3)
          .bg(t.canvas)
          .font_family("monospace")
          .text_size(10)
          .text_color(t.muted)
          .children(task.logs.map((line) => div().truncate().child(line))),
      ),
    );

const LIGHTS = {
  alert: ["blocked", "Something here needs you."],
  working: ["working", "An agent is working."],
  waiting: ["idle", "Tasks are waiting: for a slot, or the next step."],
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
const attentionTags = (t, a) => [
  ...(a.needsYou > 0 ? [tag(t, `${a.needsYou} need you`, t.blocked)] : []),
  ...(a.stuck > 0 ? [tag(t, `${a.stuck} stuck`, t.blocked)] : []),
];
