// The move-pane overlay (`part: "move-pane"`), opened from a pane's menu. It
// lists the spaces on the pane's machine, then moves the pane: park it (its pane
// goes and Herdr clears its labels), label it into the target tab, wait until
// the pane shows in that tab, then select the space, tab and pane. Adapted from
// the move-pane mod of the herdr-dfg layout set, which has no upstream.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { checking, closeOverlay, exec, focused, hc, notify, panes, props, run, setShared, shared, spaces } from "herdr";
import { colorsFor, labelArgs, machineOf, movableSpaces, pickTab, PROJECT_COLORS } from "./move-pane.js";
import { paneName } from "./pane.js";

const ICONS = "mods/factory/icons";
const MAX_TRIES = 80;
const TICK_MS = 100;

// Fixed hues for the avatars: a space's saved colour is a theme colour name or a #rrggbb.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// The avatar colours live in the shared store the picker reads, so both agree.
const spaceColors = () => {
  const { colors, changed } = colorsFor(spaces(), shared("space.colors") ?? {});
  if (changed) setShared("space.colors", colors);
  return colors;
};

const spaceColor = (t, s) => {
  if (s.name === "~") return t.dim;
  const c = spaceColors()[s.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : (MARK[c] ?? t[c] ?? t.dim);
};

export const initMovePane = (view, cx) => {
  view.moving = false;
  view.at = 0;
  view.filter = "";
  view.overlay = props()?.overlay;
  view.handle = cx.focus_handle();
  if (checking()) return;

  const p = props() ?? {};
  const terminal = p.terminal ?? focused()?.terminal ?? null;
  const pane = p.pane ?? panes().find((x) => x.terminal === terminal)?.pane ?? null;
  if (!terminal || !pane) {
    view.nothing = terminal ? "That terminal has no pane to move." : "No terminal is focused.";
    cx.timer.after(1, () => closeOverlay(view.overlay));
    return;
  }
  view.terminal = terminal;
  view.pane = pane;
  view.machine = machineOf(terminal);
  const tab = panes().find((x) => x.pane === pane)?.tab ?? null;
  view.source = spaces().find((s) => s.tabs.some((t) => t.id === tab)) ?? null;
  view.sourceTab = tab;
  view.name = paneName(panes().find((x) => x.pane === pane) ?? {});
  if (p.space) {
    start(view, p.space, p.tab, cx);
    return;
  }
  view.input = InputState.new({ placeholder: "Filter spaces…" });
  view.input.on("change", (_e, cx) => {
    view.filter = view.input.value().toLowerCase();
    view.at = 0;
    cx.notify();
  });
  view.input.on("submit", (_e, cx) => {
    const s = candidates(view)[view.at];
    if (s) choose(view, s, cx);
  });
  view.input.focus();
  cx.timer.after(600, () => view.input.focus());
};

export const movePaneView = (t, view) => {
  if (checking()) return div();
  if (view.nothing) return v_flex().id("move-pane").p(12).bg(t.popover).text_size(12.8).text_color(t.muted).child(view.nothing);
  if (view.moving) return waiting(t, view);
  const rows = candidates(view);
  view.at = Math.min(view.at, Math.max(0, rows.length - 1));
  const row = (s, i) => {
    const on = i === view.at;
    const tab = s.tabs.find((c) => c.active) ?? s.tabs[0];
    return h_flex()
      .id(`mp-${s.id}`)
      .h(32)
      .mx(4)
      .px(10)
      .rounded(7)
      .gap(9)
      .items_center()
      .cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .hover((el) => el.bg(t.hover))
      .on_click((_e, cx) => choose(view, s, cx))
      .child(
        h_flex()
          .size(18)
          .flex_none()
          .rounded(5)
          .bg(spaceColor(t, s))
          .items_center()
          .justify_center()
          .text_size(10.5)
          .font_bold()
          .text_color("#ffffff")
          .child([...s.name][0]?.toUpperCase() ?? "?"),
      )
      .child(div().flex_1().truncate().text_color(t.foreground).child(s.name))
      .when(Boolean(tab), (el) => el.child(div().text_size(11).text_color(t.dim).child(`tab ${tab.name}`)));
  };
  const step = (delta) => {
    view.at = (view.at + delta + Math.max(1, rows.length)) % Math.max(1, rows.length);
  };
  return v_flex()
    .id("move-pane")
    .track_focus(view.handle)
    .w_full()
    .min_h(0)
    .p(18)
    .gap(10)
    .bg(t.popover)
    .text_size(13)
    .on_key_down((e, cx) => {
      if (e.key === "down") step(1);
      else if (e.key === "up") step(-1);
      else if (e.key === "escape") closeOverlay(view.overlay);
      else return;
      cx.notify();
    })
    .child(
      h_flex()
        .items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(`Move ${view.name} to space…`))
        .child(
          div()
            .id("mp-esc")
            .px(6)
            .py(2)
            .rounded(5)
            .text_size(11)
            .text_color(t.dim)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => closeOverlay(view.overlay))
            .child("Esc"),
        ),
    )
    .child(
      h_flex()
        .h(36)
        .flex_none()
        .px(10)
        .gap(8)
        .items_center()
        .rounded(9)
        .border_1()
        .border_color(t.accent)
        .bg(t.background)
        .child(svg(`${ICONS}/search.svg`).size(15).text_color(t.dim))
        .child(Input.new(view.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
    )
    .when(rows.length === 0, (el) =>
      el.child(
        h_flex()
          .px(10)
          .h(28)
          .items_center()
          .text_color(t.dim)
          .child(view.filter ? `No space matches “${view.filter}”.` : "No other space on this machine."),
      ),
    )
    .children(rows.map(row));
};

const waiting = (t, view) =>
  v_flex()
    .id("move-pane")
    .p(18)
    .gap(6)
    .bg(t.popover)
    .text_size(13)
    .child(div().text_size(15).font_semibold().text_color(t.foreground).child(`Moving ${view.name}…`))
    .child(div().text_size(11).text_color(t.dim).child("The pane joins the space's active tab."));

const candidates = (view) =>
  movableSpaces(spaces(), { machine: view.machine, sourceSpaceId: view.source?.id, filter: view.filter });

const choose = (view, space, cx) => {
  const tab = pickTab(space, undefined);
  if (tab) start(view, space.id, tab.id, cx);
};

const start = (view, spaceId, tabId, cx) => {
  const target = spaces().find((s) => s.id === spaceId);
  if (!target || (target.machine ?? null) !== view.machine) {
    abort(view, "That space is not on this pane's machine.");
    return;
  }
  const tab = pickTab(target, tabId);
  if (!tab) {
    abort(view, tabId ? "That tab is gone." : "That space has no tab to move into.");
    return;
  }
  view.moving = true;
  cx.spawn(async (cx) => move(view, target, tab, cx));
  cx.notify();
};

const move = async (view, target, tab, cx) => {
  const terminal = view.terminal;
  // Its pane leaving the tab proves the park (label clear and keep off) has finished,
  // so the labels written below cannot be cleared afterwards.
  run("terminal.park", { terminal });
  if (!(await until(cx, () => !panes().some((p) => p.terminal === terminal)))) {
    abort(view, "The pane did not leave its tab in time.");
    return;
  }
  // Herdr adopts a labelled terminal into its target tab, beside that tab's last pane.
  const labelled = await labelRun(view.machine, terminal, target.id, tab.id);
  if (labelled.code !== 0) {
    restore(view);
    abort(view, labelled.stderr.trim() || "Could not label the terminal.");
    return;
  }
  if (!(await until(cx, () => panes().some((p) => p.terminal === terminal && p.tab === tab.id)))) {
    abort(view, "The pane did not appear in the target tab in time.");
    return;
  }
  run("space.select", { id: target.id });
  run("tab.select", { id: tab.id });
  run("agent.focus", { terminal });
  closeOverlay(view.overlay);
};

// The pane is already gone from its tab: label it back into its old space, or
// Herdr leaves the terminal with no pane at all.
const restore = (view) => {
  if (!view.source || !view.sourceTab) return;
  labelRun(view.machine, view.terminal, view.source.id, view.sourceTab).catch(() => {});
};

const labelRun = (machine, terminal, space, tab) => {
  const { on, args } = labelArgs(machine, terminal, space, tab);
  return on ? exec("hc", args, { on }) : hc(args);
};

const abort = (view, body) => {
  notify({ title: "Move pane", body, level: "error" });
  closeOverlay(view.overlay);
};

const until = async (cx, done) => {
  for (let i = 0; i < MAX_TRIES; i++) {
    if (done()) return true;
    await cx.sleep(TICK_MS);
  }
  return done();
};
