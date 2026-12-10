// The accept card: a popup (`part: "evidence"`, another copy of this mod) that
// shows the proof a task has before it lands, with accept and send back. It
// holds its own connection to the UI server and asks `TaskEvidence` once; the
// buttons run the same `TaskAction` the floor's action chips run.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { checking, closeOverlay, openOverlay, props } from "herdr";
import { reasonOf } from "./reason.js";
import { UiClient } from "./rpc.js";
import { button } from "./parts.js";
import { sectionsOf, verbsOf } from "./evidence.js";

const SIZE = { width: 540, height: 600 };

// Opens the card for `task` ({ key, label, actions }); `url` is the UI
// server's, which the popup connects to by itself.
export const openEvidence = (task, url) =>
  openOverlay({
    mod: "factory",
    kind: "popup",
    props: { part: "evidence", task, url },
    ...SIZE,
  });

export const initEvidence = (view, cx) => {
  view.evidence = null;
  view.failed = null;
  view.armed = false;
  view.flash = null;
  view.noting = false;
  // The mod engine makes inputs only in `init` or a handler, never while drawing.
  view.notes = InputState.new({ placeholder: "why it goes back: the author reads this" });
  if (checking()) return;
  const { task, url } = props();
  view.client = new UiClient(url);
  cx.spawn((cx) =>
    view.client.run(cx, (state) => {
      if (state === "live" && view.evidence === null) {
        view.client.call("TaskEvidence", { id: task.key }).then(
          (evidence) => {
            view.evidence = evidence;
            view.failed = null;
            cx.notify();
          },
          (error) => {
            view.failed = reasonOf(error);
            cx.notify();
          },
        );
      }
      cx.notify();
    }),
  );
};

export const evidenceView = (t, view) => {
  const { task } = props();
  const { accept, sendBack } = verbsOf(task.actions);
  const body = v_flex()
    .id("evidence-body")
    .flex_1()
    .overflow_y_scroll()
    .gap(8)
    .p(2)
    .children(bodyOf(t, view));
  const verb = (choice, kind) => {
    const armed = view.armed === choice.label;
    return button(
      t,
      `evidence-${choice.label}`,
      armed ? `${choice.label}?` : choice.label,
      (cx) => {
        if (choice.needsNotes) {
          view.noting = true;
          view.flash = null;
          cx.notify();
          view.notes.focus();
          return;
        }
        if (choice.confirm && !armed) {
          view.armed = choice.label;
          cx.notify();
          return;
        }
        run(view, cx, task.key, choice);
      },
      { kind: choice.confirm ? "danger" : kind, armed },
    );
  };
  return v_flex()
    .size_full()
    .p(8)
    .gap(6)
    .bg(t.popover)
    .text_color(t.foreground)
    .text_size(12)
    .child(div().text_color(t.muted).truncate().child(`${task.key}  ${task.label}`))
    .child(body)
    .when(view.flash !== null, (el) => el.child(div().text_color(t.blocked).child(view.flash)))
    .when(view.noting, (el) =>
      el.child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            Input.new(view.notes)
              .flex_1()
              .h(22)
              .px(6)
              .rounded(4)
              .border(1)
              .border_color(t.border)
              .bg(t.canvas)
              .text_size(12)
              .text_color(t.foreground),
          )
          .child(
            button(t, "evidence-confirm-send-back", "confirm", (cx) =>
              sendBackWith(view, cx, task.key, sendBack),
            ),
          ),
      ),
    )
    .child(
      h_flex()
        .gap(6)
        .when(accept !== null, (el) => el.child(verb(accept, "primary")))
        .when(sendBack !== null && !view.noting, (el) => el.child(verb(sendBack, "plain")))
        .child(button(t, "evidence-close", "close", () => closeOverlay(props().overlay))),
    );
};

// The lines of the card's body: what failed, a wait, or the evidence.
const bodyOf = (t, view) => {
  if (view.failed !== null) return [div().text_color(t.blocked).child(view.failed)];
  if (view.evidence === null) return [div().text_color(t.muted).child("reading...")];
  return [
    div().font_semibold().child(`${view.evidence.id}  ${view.evidence.title}`),
    ...sectionsOf(view.evidence).map((section) =>
      v_flex()
        .gap(2)
        .child(div().text_color(t.muted).text_size(11).child(section.title))
        .children(section.lines.map((line) => div().text_size(12).child(line)))
        .when(section.more !== null, (el) =>
          el.child(div().text_color(t.muted).text_size(11).child(section.more)),
        ),
    ),
  ];
};

// Sends the task back with the note typed in the card; an empty note stays on
// the card, because the author reads the note and a return without a reason says
// nothing.
const sendBackWith = (view, cx, key, choice) => {
  const notes = view.notes.value().trim();
  if (notes === "") {
    view.flash = "say why it goes back";
    cx.notify();
    return;
  }
  run(view, cx, key, { ...choice, action: { ...choice.action, notes } });
};

// Runs a choice's `TaskAction` and closes the card; a refusal stays on it.
const run = (view, cx, key, choice) => {
  view.armed = false;
  view.client.call("TaskAction", { id: key, action: choice.action }).then(
    () => closeOverlay(props().overlay),
    (error) => {
      view.flash = `${choice.label}: ${reasonOf(error)}`;
      cx.notify();
    },
  );
};
