// The popup that a right-click on the floor or a pane header opens (`menu.js` and `pane.js` make its items).
// Each popup is a separate mod instance. Its text input must be created in
// init or a handler because render can run more than once.
import { div } from "gpui-kit";
import { v_flex, InputState, Input } from "gpui-base";
import { checking, closeOverlay, openOverlay, props, run, setShared, shared } from "herdr";
import { colourItems, doneText, ITEM_HEIGHT, refusedItems } from "./menu.js";
import { row } from "./parts.js";
import { reasonOf } from "./reason.js";
import { UiClient } from "./rpc.js";
import { sendAnswer } from "./question-send.js";
import { showTerminal, windowTerminal } from "./show.js";

export const initMenu = (view, cx) => {
  view.armed = null;
  view.renaming = null;
  // The space whose colour picker is open, or null for the menu's own items.
  view.colouring = null;
  // The items a project call left in place of the menu's (`refusedItems`), and
  // whether a call is in flight.
  view.after = null;
  view.calling = false;
  view.input = InputState.new({ placeholder: "name" });
  view.input.on("submit", () => {
    const { command, args } = view.renaming;
    const name = view.input.value().trim();
    if (name === "") return;
    close();
    run(command, { ...args, name });
  });
  // Only a menu with a project call connects to the UI server.
  const { url } = props();
  if (url === undefined || checking()) return;
  view.client = new UiClient(url);
  cx.spawn((cx) => view.client.run(cx, () => {}));
};

export const menuView = (t, view) => {
  const { title } = props();
  const items = view.colouring !== null ? colourItems(view.colouring) : (view.after ?? props().items);
  if (view.renaming !== null)
    return v_flex()
      .size_full()
      .p(6)
      .gap(4)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .child(div().text_color(t.muted).child(`rename ${title}`))
      .child(Input.new(view.input).h(22).px(6).rounded(4).border(1).border_color(t.border));
  return v_flex()
    .size_full()
    .p(6)
    .bg(t.popover)
    .text_color(t.foreground)
    .text_size(12)
    .child(div().px(6).pb(2).text_color(t.muted).truncate().child(title))
    .children(
      items.map((item) => {
        const asking = view.armed === item.id;
        // A project call's reply (a refusal, or what was done) wraps; the rest are one line.
        const reply = item.id === "refused";
        return row(t, `menu-${item.id}`, (_event, cx) => pick(view, item, cx))
          .px(6)
          .when(reply, (el) => el.py(4))
          .when(!reply, (el) => el.h(ITEM_HEIGHT))
          .rounded(4)
          .flex()
          .items_center()
          .when(asking || (reply && view.failed), (el) => el.text_color(t.blocked))
          .child(asking ? item.confirm : item.label);
      }),
    );
};

const pick = (view, item, cx) => {
  if (item.confirm !== undefined && view.armed !== item.id) {
    view.armed = item.id;
    cx.notify();
    return;
  }
  const { act } = item;
  if (act.do === "none") return;
  if (act.do === "project") return callProject(view, act, cx);
  if (act.do === "colours") {
    view.colouring = act.space;
    cx.notify();
    return;
  }
  // The shared store is what the avatar colours read (`move-pane-view.js`).
  if (act.do === "colour") {
    setShared("space.colors", { ...(shared("space.colors") ?? {}), [act.space]: act.colour });
    close();
    return;
  }
  if (act.do === "rename") {
    view.renaming = act;
    view.input.set_value(act.current);
    view.input.focus();
    cx.notify();
    return;
  }
  // The popup stays until the keys are sent; a refused answer (the screen
  // moved on) shows the terminal instead.
  if (act.do === "answer") {
    sendAnswer(act.terminal, act.ask, act.index)
      .then((result) => {
        if (!result.ok) showTerminal(act.chip);
      })
      .finally(close);
    return;
  }
  close();
  if (act.do === "show") showTerminal(act.chip);
  else if (act.do === "window") windowTerminal(act.chip);
  else if (act.do === "move") openMovePane(act);
  else if (act.do === "worktree") openWorktree(act);
  else run(act.command, act.args);
};

// A registry call over the popup's own connection. A refusal stays in the
// popup as its text and the way on it names (`refusedItems`); success shows
// what was done, then closes. The floor's own streams show the result.
const callProject = (view, act, cx) => {
  if (view.calling) return;
  view.calling = true;
  cx.spawn(async (cx) => {
    try {
      const result = await view.client.call(act.tag, act.payload);
      view.failed = false;
      view.after = [{ id: "refused", label: doneText(act.tag, result), act: { do: "none" } }];
      cx.notify();
      await cx.sleep(1500);
      close();
    } catch (error) {
      view.failed = true;
      view.after = refusedItems(act, reasonOf(error), error.tag);
    }
    view.calling = false;
    cx.notify();
  });
};

// The move-pane overlay (`move-pane-view.js`), placed like herdr-app's own.
const openMovePane = (act) =>
  openOverlay({
    mod: "factory",
    kind: "popup",
    at: "top",
    offset: 40,
    width: 420,
    height: 0.7,
    props: { part: "move-pane", terminal: act.terminal, pane: act.pane },
  });

// herdr-app's shipped worktree dialog, which owns the worktree rules (root,
// folder layout, branch slug, remove checks): `{ space, action }`, or
// `{ folder, action }` for a project with no open space.
const openWorktree = ({ do: _do, ...worktree }) =>
  openOverlay({
    mod: "worktree",
    kind: "dialog",
    ...(worktree.action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
    props: worktree,
  });

const close = () => closeOverlay(props().overlay);
