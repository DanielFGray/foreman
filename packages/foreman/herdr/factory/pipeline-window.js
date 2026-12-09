// A project's pipeline editor (`part: "pipeline"`): a floating window, one per
// project, that holds everything the floor leaves out of its read-only
// drawings: the "+" on wires, draft save and discard, composite definitions and
// the block inspector. It is another copy of this mod, so it opens its own
// connection, its own `Pipeline` stream and its own editable `Desk`.
//
// herdr drags a window by any press the mod does not stop, so the body stops
// every press; only the title bar drags the window.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, closeOverlay, openOverlay, props, settings } from "herdr";
import { DEFAULT_URL, UiClient } from "./rpc.js";
import { Desk } from "./desk.js";
import { projectDrawing } from "./drawing.js";
import { tokensByBlock } from "./floor.js";
import { button, stateColour } from "./parts.js";
import { showTaskAgent } from "./show.js";
import { pipelineSpec } from "./windows.js";

const INSPECTOR_WIDTH = 380;
// The standard pipelines a project with none can start from (`StartFrom`).
const STANDARDS = ["checkout", "worktree", "direct"];

export const openPipeline = (project, url) => openOverlay(pipelineSpec(project, url));

export const initPipeline = (view, cx) => {
  const { project, url } = props();
  view.project = project;
  // The project's tasks, from the `Factory` stream.
  view.tokens = [];
  view.connection = "connecting";
  // Event positions are window pixels; the desk works in drawn lengths.
  const host = {
    zoom: 1,
    flash: null,
    client: null,
    redraw: () => cx.notify(),
    later: (fn) => cx.spawn(async (cx) => fn(cx)),
    showAgent: showTaskAgent,
    drawn: (point) => {
      const k = Number(settings().zoom) || 1;
      return { x: point.x / k, y: point.y / k };
    },
  };
  view.host = host;
  view.desk = new Desk(host, { editable: true });
  if (checking()) return;
  view.client = new UiClient(url ?? DEFAULT_URL);
  host.client = view.client;
  view.client.stream(
    "Factory",
    null,
    (factory) => {
      view.tokens = factory.boxes.find((box) => box.project === project)?.tokens ?? [];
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
  if (drawing.blocks.length === 0) return starting(t, view);
  const definitionOpen = desk.lines.get(project)?.definition != null;
  return projectDrawing(
    t,
    drawing,
    definitionOpen ? [] : view.tokens,
    {
      block: (block, tokens) => desk.blockView(t, project, block, tokens),
      // A token is a dot here; the floor draws the tokens with their detail.
      token: (token, x, y, size) =>
        div().absolute().left(x).top(y).size(size).rounded(size).bg(stateColour(t, token.state)),
      over: desk.pluses(t, project, drawing),
    },
    view.host.zoom,
  );
};

// A project with no blocks starts from one of the standard pipelines (`StartFrom`).
const starting = (t, { desk, project }) =>
  h_flex()
    .gap(6)
    .items_center()
    .child(div().text_color(t.muted).child("no pipeline yet, start from"))
    .children(
      STANDARDS.map((standard) =>
        button(t, `start-from-${standard}`, standard, (cx) =>
          desk.change({ _tag: "StartFrom", standard }, cx),
        ),
      ),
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
