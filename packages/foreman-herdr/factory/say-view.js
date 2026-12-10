// The "say" popup (`part: "say"`): the project (a picker, or a title when a
// card opened it) and a text input. Submitting
// runs `foreman intake <project> <words>`, which starts the project's intake
// agent or sends the words to the live one, then shows its terminal where the
// layout's `factory_terminals` choice says. It is another copy of this mod, so
// it holds its own state; a mod's text input must be made in `init`.
import { div } from "gpui-kit";
import { v_flex, InputState, Input } from "gpui-base";
import { closeOverlay, exec, openOverlay, props } from "herdr";
import { picker } from "./parts.js";
import { addressOf, sayArgs, sayProps } from "./say.js";
import { showTerminal } from "./show.js";

const WIDTH = 340;
const HEIGHT = 96;

// Opens the popup. A card passes its `project`; the top bar passes none and
// the `choices` (`sayChoices`) its picker offers, starting on the selection.
export const openSay = (project, choices = null) =>
  openOverlay({
    mod: "factory",
    kind: "popup",
    props: { part: "say", ...sayProps(project, choices) },
    width: WIDTH,
    height: HEIGHT,
  });

export const initSay = (view, _cx) => {
  view.chosen = props().project;
  view.sending = false;
  view.problem = null;
  view.input = InputState.new({ placeholder: "what needs doing?" });
  view.input.on("submit", (_event, cx) => send(view, cx));
};

export const sayView = (t, view) => {
  const { projects } = props();
  return v_flex()
    .size_full()
    .p(6)
    .gap(4)
    .bg(t.popover)
    .text_color(t.foreground)
    .text_size(12)
    .child(
      projects === null
        ? div().font_semibold().child(`Add work to ${view.chosen}`)
        : projects.length === 0
          ? div().text_color(t.muted).child("no open project to say it to")
          : picker(t, "to", projects, view.chosen, (choice, cx) => {
              view.chosen = choice;
              cx.notify();
            }),
    )
    .child(Input.new(view.input).h(22).px(6).rounded(4).border(1).border_color(t.border))
    .when(view.sending || view.problem !== null, (el) =>
      el.child(
        div()
          .text_color(view.problem === null ? t.muted : t.blocked)
          .child(view.problem ?? "starting the agent…"),
      ),
    );
};

const send = (view, cx) => {
  const words = view.input.value().trim();
  if (view.sending || view.chosen === null || words === "") return;
  view.sending = true;
  view.problem = null;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const result = await exec("foreman", sayArgs(view.chosen, words));
      const terminal = result.code === 0 ? addressOf(result.stdout) : null;
      if (terminal === null) {
        view.problem = result.stderr.trim() || result.stdout.trim() || `foreman exited ${result.code}`;
      } else {
        closeOverlay(props().overlay);
        showTerminal({ terminal, title: `intake ${view.chosen}`, status: "working" });
      }
    } catch (error) {
      view.problem = String(error?.message ?? error);
    }
    view.sending = false;
    cx.notify();
  });
};
