// A project's pipeline editor (`part: "pipeline"`): a floating window, one per
// project, that holds everything the floor leaves out of its read-only
// drawings: the "+" on wires, draft save and discard, composite definitions and
// the block inspector. It is another copy of this mod, so it opens its own
// connection, its own `Pipeline` stream and its own `Desk`.
//
// herdr drags a window by any press the mod does not stop, so the body stops
// every press; only the title bar drags the window.
import { div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { checking, closeOverlay, openOverlay, props, settings } from "herdr";
import { DEFAULT_URL, UiClient } from "./rpc.js";
import { Desk } from "./desk.js";
import { projectDrawing } from "./drawing.js";
import { shows, tokensByBlock } from "./floor.js";
import { button, stateColour } from "./parts.js";
import { showTaskAgent } from "./show.js";
import { pipelineSpec } from "./windows.js";
import { fillZoom } from "./view.js";

const INSPECTOR_WIDTH = 380;
// How a token moves to its next place: quick, so a busy belt reads as motion
// rather than as a queue of slow animations.
const GLIDE = { duration: 450, easing: "ease-in-out" };

// `task` is a task key to select once the window knows where it stands.
export const openPipeline = (project, url, task) =>
  openOverlay(pipelineSpec(project, url, task));

export const initPipeline = (view, cx) => {
  const { project, url, task } = props();
  view.project = project;
  // The task to select; cleared once its block is selected.
  view.pendingTask = task ?? null;
  // The project's tasks, from the `Factory` stream.
  view.tokens = [];
  view.connection = "connecting";
  // Event positions are window pixels; the desk works in drawn lengths.
  const host = {
    zoom: 1,
    flash: null,
    client: null,
    redraw: () => {
      selectPending(view, cx);
      cx.notify();
    },
    later: (fn) => cx.spawn(async (cx) => fn(cx)),
    showAgent: showTaskAgent,
    drawn: (point) => {
      const k = Number(settings().zoom) || 1;
      return { x: point.x / k, y: point.y / k };
    },
  };
  view.host = host;
  view.desk = new Desk(host);
  view.scroll = ScrollHandle.new();
  // The window opens with the whole drawing in view (`fitted` once done);
  // after that the zoom is the operator's.
  view.fitted = false;
  if (checking()) return;
  view.client = new UiClient(url ?? DEFAULT_URL);
  host.client = view.client;
  view.client.stream(
    "Factory",
    null,
    (factory) => {
      view.tokens = factory.boxes.find((box) => box.project === project)?.tokens ?? [];
      selectPending(view, cx);
      cx.notify();
    },
    (reason) => {
      view.connection = `stream ended: ${reason}`;
      cx.notify();
    },
  );
  view.desk.follow([project]);
  view.desk.select(project, null, cx);
  cx.spawn((cx) =>
    view.client.run(cx, (state) => {
      view.connection = state;
      cx.notify();
    }),
  );
};

// Selects the block the pending task stands at, once both its token and the
// project's drawing have arrived. A task at no block of the drawing selects
// nothing.
const selectPending = (view, cx) => {
  if (view.pendingTask === null) return;
  const drawing = view.desk.drawingOf(view.project);
  const token = view.tokens.find((one) => one.key === view.pendingTask);
  if (drawing?.blocks === undefined || token === undefined) return;
  view.pendingTask = null;
  const block = token.node === null ? undefined : drawing.blocks.find((one) => shows(one, token.node));
  if (block !== undefined) view.desk.select(view.project, block.id, cx);
};

export const pipelineView = (t, view) => {
  const { desk, project } = view;
  const inspector = inspectorOf(t, view);
  return v_flex()
    .size_full()
    .bg(t.canvas)
    .text_color(t.foreground)
    .text_size(12)
    .child(titleBar(t, view))
    .child(
      h_flex()
        .id("pipeline-body")
        .flex_1()
        .min_h(0)
        // A press the mod does not stop drags the window.
        .on_mouse_down("left", (_event, cx) => {
          cx.stop_propagation();
          desk.drag.pressedAnywhere();
        })
        .on_mouse_move((event, cx) => {
          if (desk.dragMoved(view.host.drawn(event.position))) cx.notify();
        })
        .on_mouse_up("left", (_event, cx) => {
          desk.dragReleased(cx);
          cx.notify();
        })
        .child(
          v_flex()
            .id("pipeline-drawing")
            .flex_1()
            .min_w(0)
            .h_full()
            .overflow_scroll()
            .track_scroll(view.scroll)
            .on_scroll_wheel((event, cx) => {
              if (event.modifiers.control) zoomBy(view, -event.delta.y / 400, cx);
            })
            .on_pinch((event, cx) => zoomBy(view, event.delta, cx))
            .gap(6)
            .p(10)
            .child(desk.tools(t, project) ?? div())
            .child(drawingOf(t, view)),
        )
        .when(inspector !== null, (el) =>
          el.child(
            div()
              .id("pipeline-inspector")
              .w(INSPECTOR_WIDTH)
              .flex_none()
              .h_full()
              .overflow_y_scroll()
              .p(10)
              .border_l(1)
              .border_color(t.border)
              .child(inspector),
          ),
        ),
    );
};

// The bar a press drags the window by; its close button stops its own press.
const titleBar = (t, view) =>
  h_flex()
    .h(28)
    .flex_none()
    .px(8)
    .gap(8)
    .items_center()
    .bg(t.chrome)
    .child(div().flex_1().truncate().child(`${view.project} pipeline`))
    .when(view.host.flash !== null, (el) =>
      el.child(div().text_color(view.host.flash.failed ? t.blocked : t.done).child(view.host.flash.text)),
    )
    .when(view.connection !== "live", (el) => el.child(div().text_color(t.muted).child(view.connection)))
    .child(zoomButton(t, "pipeline-zoom-out", "−", "Zoom out (Ctrl+wheel)", (cx) => zoomBy(view, -0.2, cx)))
    .child(
      zoomButton(t, "pipeline-zoom-fit", `${Math.round(view.host.zoom * 100)}%`, "Fit the whole pipeline in the window", (cx) => {
        fit(view);
        cx.notify();
      }),
    )
    .child(zoomButton(t, "pipeline-zoom-in", "+", "Zoom in (Ctrl+wheel)", (cx) => zoomBy(view, 0.2, cx)))
    .child(
      button(t, "pipeline-close", "×", (cx) => {
        cx.stop_propagation();
        closeOverlay(props().overlay);
      }).on_mouse_down("left", (_event, cx) => cx.stop_propagation()),
    );

const drawingOf = (t, view) => {
  const { desk, project } = view;
  const drawing = desk.drawingOf(project);
  if (drawing === undefined) return div().text_color(t.muted).child("drawing…");
  if (drawing.failed !== undefined) return div().text_color(t.blocked).child(drawing.failed);
  if (drawing.blocks.length === 0) return starting(t);
  if (!view.fitted) fit(view);
  const definitionOpen = desk.lines.get(project)?.definition != null;
  return projectDrawing(
    t,
    drawing,
    definitionOpen ? [] : view.tokens,
    {
      block: (block, tokens) => desk.blockView(t, project, block, tokens),
      // A token is a dot here; the floor draws the tokens with their detail.
      // Its id is its task, so when a reading moves the task the same element
      // slides to its new place instead of a new dot appearing there.
      token: (token, x, y, size) =>
        div()
          .id(`token-${token.key}`)
          .absolute()
          .left(x)
          .top(y)
          .transition("left", GLIDE)
          .transition("top", GLIDE)
          .size(size)
          .rounded(size)
          .bg(stateColour(t, token.state)),
      over: desk.pluses(t, project, drawing),
    },
    view.host.zoom,
  );
};

// A project with no blocks has nothing to draw yet. The "+ source" chip in the
// tool row above is how its drawing starts.
const starting = (t) =>
  div()
    .text_color(t.muted)
    .child(
      "no pipeline yet: add a source with + source above, or copy an example from examples/blueprints",
    );

// The selected block's inspector, with the tasks standing at it.
const inspectorOf = (t, { desk, tokens }) => {
  if (desk.selected === null || desk.shown === null) return null;
  const here =
    desk.definition !== null
      ? []
      : (tokensByBlock(desk.view().drawing, tokens).get(desk.selected) ?? []);
  return desk.inspector(t, here);
};

const ZOOM_MIN = 0.3;
const ZOOM_MAX = 2;
// Room the drawing needs beyond its blocks: the tool row above and the task
// dots under the blocks.
const MARGIN = { width: 30, height: 90 };

// Sets the zoom so the whole drawing fits the drawing area. Does nothing until
// the drawing and the area have sizes, so the first render that has both fits.
const fit = (view) => {
  const drawing = view.desk.drawingOf(view.project);
  const room = view.scroll.viewport_size();
  if (drawing?.blocks === undefined || drawing.blocks.length === 0 || room.width <= 0) return;
  view.host.zoom = fillZoom(
    { width: drawing.width + MARGIN.width, height: drawing.height + MARGIN.height },
    room,
    ZOOM_MIN,
    ZOOM_MAX,
  );
  view.fitted = true;
};

const zoomBy = (view, delta, cx) => {
  view.host.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, view.host.zoom * (1 + delta)));
  view.fitted = true;
  cx.notify();
};

// A title-bar button; it stops its press, which would otherwise drag the window.
const zoomButton = (t, id, label, tip, onClick) =>
  button(t, id, label, (cx) => {
    cx.stop_propagation();
    onClick(cx);
  })
    .tooltip(tip)
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation());
