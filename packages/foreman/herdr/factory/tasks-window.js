// A project's Tasks window (`part: "tasks"`): its open and in-progress tasks as
// a tech tree. A task is a node, a line joins it to each task it waits for, an
// epic is a coloured frame round its tasks, and a task an agent works on glows
// and names the step it stands at. The layout and node states are pure
// (`tech-tree.js`); this draws them.
//
// It is another copy of this mod, so it opens its own connection: the
// `PipelineGraph` call gives the tree, and the `Factory` stream gives the
// tokens that name each task's step and tell when to ask for the tree again.
//
// A click picks a task (shift-click adds or removes one). Send through lists
// the picks and what they wait for (`send-set.js`) for a confirmation, then
// sends one `PolicySet` per task per held step, setting the task's own mode to
// `on`; Clear sends `PolicyClear` for each picked task whose own scope holds a
// mode.
import { div, PathBuilder } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, closeOverlay, openOverlay, props } from "herdr";
import { DEFAULT_URL, UiClient } from "./rpc.js";
import { button, card } from "./parts.js";
import { reasonOf } from "./reason.js";
import { fade } from "./style.js";
import { openPipeline } from "./pipeline-window.js";
import { confirmLines, offerOf, pickedAfter, picksIn, sendSetOf } from "./send-set.js";
import { layoutOf, nodeStateOf, tokenIndex, tokensSignature } from "./tech-tree.js";
import { tasksSpec } from "./windows.js";

// The statuses a graph shows: the work still to do.
const STATUSES = ["open", "in_progress"];

export const openTasks = (project, url) => openOverlay(tasksSpec(project, url));

export const initTasks = (view, cx) => {
  const { project, url } = props();
  view.project = project;
  view.url = url;
  // `null` until the first answer; then a `GraphView`, or `{ failed }`.
  view.graph = null;
  view.tokens = [];
  view.signature = null;
  view.loading = false;
  view.flash = null;
  // The picked task ids, and the tasks a send-through waits on the operator.s
  // confirmation for (null while none does).
  view.picks = new Set();
  view.confirming = null;
  view.connection = "connecting";
  if (checking()) return;
  view.client = new UiClient(url ?? DEFAULT_URL);
  view.client.stream(
    "Factory",
    null,
    (factory) => {
      view.tokens = factory.boxes.find((box) => box.project === project)?.tokens ?? [];
      // A task entering, leaving or moving on the floor changes the tree.
      const signature = tokensSignature(view.tokens);
      if (signature !== view.signature) {
        view.signature = signature;
        loadGraph(view, cx);
      }
      cx.notify();
    },
    (reason) => {
      view.connection = `stream ended: ${reason}`;
      cx.notify();
    },
  );
  cx.spawn((cx) =>
    view.client.run(cx, (state) => {
      view.connection = state;
      cx.notify();
    }),
  );
};

// Asks for the tree. One call runs at a time; a change that arrives meanwhile
// is asked for after it.
const loadGraph = (view, cx) => {
  if (view.loading) {
    view.stale = true;
    return;
  }
  view.loading = true;
  view.stale = false;
  cx.spawn(async (cx) => {
    try {
      view.graph = await view.client.call("PipelineGraph", {
        project: view.project,
        statuses: STATUSES,
      });
    } catch (error) {
      view.graph = { failed: reasonOf(error) };
    }
    view.loading = false;
    if (view.graph.items !== undefined) view.picks = picksIn(view.picks, view.graph);
    if (view.stale) loadGraph(view, cx);
    cx.notify();
  });
};

// Runs the calls in order, says what happened on the flash line and loads the
// tree again, so a mark follows the modes it shows.
const act = (view, cx, done, calls) => {
  view.flash = null;
  view.confirming = null;
  cx.spawn(async (cx) => {
    try {
      for (const [tag, payload] of calls) await view.client.call(tag, payload);
      view.flash = { text: done, failed: false };
    } catch (error) {
      view.flash = { text: `${done}: ${reasonOf(error)}`, failed: true };
    }
    loadGraph(view, cx);
    cx.notify();
  });
  cx.notify();
};

const sendCalls = (held, tasks) =>
  tasks.flatMap((task) =>
    held.map((step) => ["PolicySet", { step, mode: "on", scope: task.id }]),
  );

export const tasksView = (t, view) =>
  v_flex()
    .size_full()
    .bg(t.canvas)
    .text_color(t.foreground)
    .text_size(12)
    .child(titleBar(t, view))
    // A press the mod does not stop drags the window.
    .child(
      div()
        .id("tasks-body")
        .flex_1()
        .min_h(0)
        .overflow_scroll()
        .p(10)
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .child(body(t, view)),
    );

// The bar a press drags the window by; its close button stops its own press.
const titleBar = (t, view) =>
  h_flex()
    .h(28)
    .flex_none()
    .px(8)
    .gap(8)
    .items_center()
    .bg(t.chrome)
    .child(div().flex_1().truncate().child(`${view.project} tasks`))
    .when(view.flash !== null, (el) =>
      el.child(div().text_color(view.flash.failed ? t.blocked : t.done).child(view.flash.text)),
    )
    .when(view.connection !== "live", (el) => el.child(div().text_color(t.muted).child(view.connection)))
    .child(
      button(t, "tasks-close", "×", (cx) => {
        cx.stop_propagation();
        closeOverlay(props().overlay);
      }).on_mouse_down("left", (_event, cx) => cx.stop_propagation()),
    );

const body = (t, view) => {
  const { graph } = view;
  if (graph === null) return div().text_color(t.muted).child("tasks…");
  if (graph.failed !== undefined) return div().text_color(t.blocked).child(graph.failed);
  if (graph.items.length === 0)
    return div()
      .text_color(t.muted)
      .child(
        `${view.project} has no open tasks. Add one with the speech bubble on its card, or file it with foreman add.`,
      );
  return v_flex().gap(10).child(actions(t, view, graph)).child(tree(t, view, layoutOf(graph)));
};

// The row above the tree: what is picked, and the Send through and Clear
// buttons; or, while a send-through waits for confirmation, the tasks it covers.
const actions = (t, view, graph) => {
  if (view.confirming !== null) return confirmation(t, view, graph);
  const offer = offerOf(graph, view.picks);
  return h_flex()
    .items_center()
    .gap(8)
    .child(
      button(
        t,
        "tasks-send",
        "Send through",
        (cx) => {
          if (offer.send.why !== null) view.flash = { text: offer.send.why, failed: false };
          else view.confirming = sendSetOf(view.picks, graph);
          cx.notify();
        },
        { kind: offer.send.why === null ? "primary" : "plain" },
      ).when(offer.send.why !== null, (el) => el.opacity(0.5)),
    )
    .when(offer.revoke.length > 0, (el) =>
      el.child(
        button(t, "tasks-clear", `Clear ${offer.revoke.length}`, (cx) =>
          act(
            view,
            cx,
            `cleared ${offer.revoke.length}`,
            offer.revoke.map((id) => ["PolicyClear", { scope: id }]),
          ),
        ).tooltip("Take back each picked task's own modes."),
      ),
    )
    .child(
      div()
        .text_color(t.muted)
        .child(
          offer.send.why ??
            `${view.picks.size} picked. Send through sets the modes of what they wait for too.`,
        ),
    );
};

const confirmation = (t, view, graph) => {
  const [heading, ...lines] = confirmLines(view.confirming);
  return v_flex()
    .gap(4)
    .p(8)
    .rounded(8)
    .border(1)
    .border_color(t.accent)
    .child(div().font_semibold().child(heading))
    .children(lines.map((line) => div().truncate().child(line)))
    .child(
      h_flex()
        .gap(8)
        .child(
          button(
            t,
            "tasks-confirm",
            "Confirm",
            (cx) => {
              const tasks = sendSetOf(view.picks, graph);
              act(view, cx, `set ${tasks.length}`, sendCalls(graph.heldSteps, tasks));
            },
            { kind: "primary" },
          ),
        )
        .child(
          button(t, "tasks-cancel", "Cancel", (cx) => {
            view.confirming = null;
            cx.notify();
          }),
        ),
    );
};

const tree = (t, view, layout) => {
  const tokens = tokenIndex(view.tokens);
  return div()
    .relative()
    .w(layout.width)
    .h(layout.height)
    .children(layout.frames.map((frame) => frameView(t, frame)))
    .child(linksLayer(t, layout))
    .children(layout.nodes.map((node) => nodeView(t, view, node, tokens.get(node.item.id))));
};

// An epic: a tinted box round its tasks, titled with the epic's.
const frameView = (t, frame) => {
  const colour = t[frame.hue];
  return div()
    .id(`epic-${frame.epic.id}`)
    .absolute()
    .left(frame.x)
    .top(frame.y)
    .w(frame.width)
    .h(frame.height)
    .rounded(10)
    .border(1)
    .border_color(fade(colour, 0.6))
    .bg(fade(colour, 0.07))
    .child(
      div()
        .px(8)
        .pt(2)
        .truncate()
        .text_size(10)
        .text_color(colour)
        .tooltip(`${frame.epic.id} ${frame.epic.title}`)
        .child(frame.epic.title),
    );
};

// Every link as one stroked path over the tree, a line from each prerequisite to
// the task that waits for it; a link into a locked task is dimmer.
const linksLayer = (t, layout) =>
  div()
    .absolute()
    .left(0)
    .top(0)
    .size_full()
    .children(
      layout.links.map((link) => {
        const [first, ...rest] = link.points;
        let path = PathBuilder.stroke(1.5).move_to(first[0], first[1]);
        for (const [x, y] of rest) path = path.line_to(x, y);
        return window
          .paint_path(path.build(), fade(t.muted, 0.7))
          .absolute()
          .left(0)
          .top(0)
          .size_full();
      }),
    );

const nodeView = (t, view, node, token) => {
  const { item } = node;
  const state = nodeStateOf(item, token);
  const open = state.active && token !== undefined;
  const picked = view.picks.has(item.id);
  return card(t, `task-${item.id}`, {
    selected: picked,
    onClick: (event, cx) => {
      view.picks = pickedAfter(view.picks, item.id, event.modifiers?.shift === true);
      cx.notify();
    },
  })
    .absolute()
    .left(node.x)
    .top(node.y)
    .w(node.width)
    .h(node.height)
    .px(8)
    .py(4)
    .flex()
    .flex_col()
    .justify_center()
    .when(state.locked && !state.active, (el) => el.opacity(0.45))
    .when(state.active, (el) =>
      el.border_color(t.working).bg(fade(t.working, 0.16)).shadow_lg(),
    )
    .when(picked, (el) => el.border_color(t.accent))
    .tooltip(tooltipOf(item, state))
    .child(div().truncate().child(item.title))
    .child(
      h_flex()
        .gap(6)
        .text_size(10)
        .child(div().flex_none().text_color(t.muted).child(item.id))
        .when(state.locked && !state.active, (el) =>
          el.child(div().text_color(t.muted).child("locked")),
        )
        .when(state.active, (el) => el.child(stepLink(t, view, item, state, open)))
        .child(div().flex_1())
        .when(state.scoped, (el) => el.child(modeMark(t, item.modes))),
    );
};

// The step an in-progress task stands at; a click on it opens the project's
// pipeline window with the task selected, and does not pick the task.
const stepLink = (t, view, item, state, open) =>
  div()
    .id(`step-${item.id}`)
    .truncate()
    .text_color(t.working)
    .when(open, (el) =>
      el
        .cursor_pointer()
        .on_click((_event, cx) => {
          cx.stop_propagation();
          openPipeline(view.project, view.url, item.id);
        }),
    )
    .child(`${state.step ?? "in progress"}${open ? " ›" : ""}`);

// A card's scope modes in a few words: which steps an own or epic entry
// decides, and the scopes behind them.
const modeMark = (t, modes) => {
  const scoped = modes.filter((one) => one.scope !== null);
  const what = scoped.map((one) => `${one.step}:${one.mode}`).join(", ");
  const scopes = [...new Set(scoped.map((one) => one.scope))];
  return div()
    .flex_none()
    .text_color(t.done)
    .tooltip(`${what} by ${scopes.join(", ")}`)
    .child(scoped.length === 1 ? what : `${what} set`);
};

const tooltipOf = (item, state) =>
  [
    `${item.id} ${item.title}`,
    state.locked ? `waits for ${item.waitsFor.join(", ")}` : null,
    state.active ? "Click its step to open it in the pipeline." : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
