// The popup that a right-click on the floor opens (`menu.js` makes its items).
// It is another copy of this mod (`part: "menu"`), so it holds its own state:
// the item armed to confirm, and the text input of a rename. A mod's text input
// must be made in `init` or a handler, never in `render`.
import { div } from "gpui-kit";
import { v_flex, InputState, Input } from "gpui-base";
import { checking, closeOverlay, openOverlay, props, run } from "herdr";
import { doneText, refusedItems } from "./menu.js";
import { row } from "./parts.js";
import { reasonOf } from "./reason.js";
import { UiClient } from "./rpc.js";
import { sendAnswer } from "./question-send.js";
import { showTerminal, windowTerminal } from "./show.js";

// Opens a right-click menu as a popup at the pointer. `url` is the UI server a
// project call needs; a menu without one passes undefined.
export const openMenuPopup = (title, items, url) =>
  openOverlay({
    mod: "factory",
    kind: "popup",
    props: { part: "menu", title, items, url },
    ...menuSize(items.length, url !== undefined),
  });

const ITEM_HEIGHT = 26;
const PAD = 12;
const RENAME_HEIGHT = 70;
const REFUSAL_HEIGHT = 110;

// The popup's size for a menu of `count` items. A menu with a project call
// (`calls`) has room for a refusal's text and the items that follow it.
export const menuSize = (count, calls = false) => ({
  width: calls ? 340 : 260,
  height: Math.max(RENAME_HEIGHT, count * ITEM_HEIGHT + PAD + 22) + (calls ? REFUSAL_HEIGHT : 0),
});

export const initMenu = (view, cx) => {
  view.armed = null;
  view.renaming = null;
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
  const items = view.after ?? props().items;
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

// A click on an item: one that needs a confirm arms first, a rename opens its
// input, the rest run and close the popup.
const pick = (view, item, cx) => {
  if (item.confirm !== undefined && view.armed !== item.id) {
    view.armed = item.id;
    cx.notify();
    return;
  }
  const { act } = item;
  if (act.do === "none") return;
  if (act.do === "project") return callProject(view, act, cx);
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

const close = () => closeOverlay(props().overlay);
