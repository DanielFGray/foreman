// The title bar of a terminal window (`windows.js`). A task's window shows
// the task, a button that docks the agent where the layout's placement choice
// puts a docked agent (beside the floor, or its own space and tab), and one
// that closes the window. A plain terminal's window shows the terminal's live
// title and only the close button.
// A press anywhere else on the bar drags the window, so the buttons stop
// theirs.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { closeOverlay, panes, run, setShared, shared } from "herdr";
import { WINDOWS_KEY } from "./windows.js";

export const windowBar = (t, { task, label, terminal, overlay }) =>
  h_flex()
    .size_full()
    .px(8)
    .gap(8)
    .items_center()
    .bg(t.chrome)
    .text_color(t.foreground)
    .text_size(12)
    .child(div().flex_1().truncate().child(heading(task, label, terminal)))
    .when(task !== null, (el) =>
      el.child(
        button(
          t,
          "dock",
          "Close this window and show the agent beside the floor or in its tab",
          () => {
            close(task, overlay);
            run("agent.focus", { terminal });
          },
        ),
      ),
    )
    .child(button(t, "×", "Close this window", () => close(task, overlay)));

// The floor reopens every task the shared list names, so the task leaves the
// list before its window closes.
const close = (task, overlay) => {
  const keys = shared(WINDOWS_KEY);
  if (task !== null && Array.isArray(keys))
    setShared(
      WINDOWS_KEY,
      keys.filter((key) => key !== task),
    );
  closeOverlay(overlay);
};

const heading = (task, label, terminal) =>
  task === null
    ? (panes().find((pane) => pane.terminal === terminal)?.title ?? label)
    : `${task}  ${label}`;

const button = (t, text, tip, onClick) =>
  div()
    .id(`window-${text}`)
    .px(6)
    .rounded(4)
    .border(1)
    .border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .tooltip(tip)
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .on_click((_event, cx) => {
      cx.stop_propagation();
      onClick();
    })
    .child(text);
