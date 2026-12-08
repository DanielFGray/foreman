// The title bar of a terminal window (`windows.js`): the task (none for a
// plain terminal's window, which shows its live title), a button that shows
// the agent in its own space and tab (a task's window only), and one that
// closes the window.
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
        button(t, "tab", "Show this agent in its space and tab", () =>
          run("agent.focus", { terminal }),
        ),
      ),
    )
    .child(
      button(t, "×", "Close this window", () => {
        // The floor reopens every task the shared list names, so the task
        // leaves the list before its window closes.
        const keys = shared(WINDOWS_KEY);
        if (task !== null && Array.isArray(keys))
          setShared(
            WINDOWS_KEY,
            keys.filter((key) => key !== task),
          );
        closeOverlay(overlay);
      }),
    );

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
