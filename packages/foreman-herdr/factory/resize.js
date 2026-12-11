// Floats the mod sizes itself. herdr-app sizes a window to its content when the
// spec names no width or height, and offers no resize of its own, so the
// Pipeline and Tasks windows carry their size in their content and a grip in the
// bottom-right corner changes it. Each kind of window remembers its last size
// in shared state, so the next one of that kind opens at it.
import { div } from "gpui-kit";
import { setShared, shared } from "herdr";
import { rememberedSize, sizeAfter } from "./windows.js";

const SIZES_KEY = "factory.windowSizes";
const GRIP = 16;

// `content` (which fills its parent) in a box of the view's size, with the
// grip. A press on the grip starts a drag; window-wide moves follow it even
// when the pointer outruns the box, and the release saves the size.
export const resizable = (t, view, part, content) => {
  view.size ??= rememberedSize(shared(SIZES_KEY), part);
  view.resizing ??= null;
  return div()
    .id(`${part}-frame`)
    .relative()
    .w(view.size.width)
    .h(view.size.height)
    .on_window_mouse_move((event, cx) => {
      if (view.resizing === null) return;
      view.size = sizeAfter(view.resizing.start, view.resizing.from, event.position);
      cx.notify();
    })
    .on_window_mouse_up("left", (_event, cx) => {
      if (view.resizing === null) return;
      view.resizing = null;
      const sizes = shared(SIZES_KEY);
      setShared(SIZES_KEY, {
        ...(sizes !== null && typeof sizes === "object" ? sizes : {}),
        [part]: view.size,
      });
      cx.notify();
    })
    .child(content)
    .child(
      div()
        .id(`${part}-grip`)
        .absolute()
        .right(0)
        .bottom(0)
        .size(GRIP)
        .cursor_nwse_resize()
        .tooltip("Drag to resize")
        // A press the mod does not stop drags the whole window instead.
        .on_mouse_down("left", (event, cx) => {
          cx.stop_propagation();
          view.resizing = { start: view.size, from: event.position };
        })
        .child(
          div()
            .absolute()
            .right(3)
            .bottom(3)
            .size(8)
            .border_r(2)
            .border_b(2)
            .border_color(t.muted),
        ),
    );
};
