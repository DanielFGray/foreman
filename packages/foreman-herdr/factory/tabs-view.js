// The tab row (`part: "tabs"`): draws the active space's `SpaceInfo.tabs`
// with click-to-select, drag-to-reorder, double-click rename, right-click menu
// (`menu-view.js`), active close button, overflow pills and a new-tab button.
//
// Panel toggles, fleet state, plan usage and window buttons live in `chrome-bar.js`
// (`part: "bar"`), so this block only owns the tabs themselves.
// Adapted from herdr-app's `tabs-dfg` / `sheet-tabs` mods (Apache-2.0).
import { div, image, svg } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { openOverlay, panes, run, spaces } from "herdr";
import { menuSize } from "./menu-view.js";
import {
  hiddenTabs,
  moveIndex,
  overflowMenu,
  tabLabel,
  tabLead,
  tabMenu,
  wheelAction,
} from "./tabs.js";

const ICONS = "mods/factory/icons";
const MEASURE_MS = 30;

export const initTabs = (view) => {
  view.pressed = null;
  view.scroll = ScrollHandle.new();
  view.shown = [];
  view.widths = new Map();
  view.edges = { left: [], right: [] };
  view.measuring = null;
};

// Scroll position settles after layout: re-check overflow shortly after a
// resize, wheel or tab change.
const measure = (view, cx) => {
  if (!view.shown.length || view.measuring) return;
  view.measuring = cx.timer.after(MEASURE_MS, (cx) => {
    view.measuring = null;
    const next = hiddenTabs(
      view.shown,
      view.widths,
      view.scroll.offset().x,
      view.scroll.viewport_size().width,
    );
    if (next === null) return;
    const key = (e) => `${e.left}|${e.right}`;
    if (key(next) !== key(view.edges)) {
      view.edges = next;
      cx.notify();
    }
  });
};

const openMenu = (title, items) => {
  const { width, height } = menuSize(items.length);
  openOverlay({
    mod: "factory",
    kind: "popup",
    width,
    height,
    props: { part: "menu", title, items },
  });
};

export const tabsView = (t, view) => {
  const space = spaces().find((one) => one.active);
  const shown = space?.tabs ?? [];
  const allPanes = panes();
  view.shown = shown;
  const active = shown.findIndex((tab) => tab.active);
  const stop = (_event, cx) => cx.stop_propagation();

  const ids = new Set(shown.map((tab) => tab.id));
  const hiddenLeft = view.edges.left.filter((id) => ids.has(id));
  const hiddenRight = view.edges.right.filter((id) => ids.has(id));

  const iconButton = (id, icon, tip, onClick) =>
    div()
      .id(id)
      .size(24)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(tip)
      .tooltip(tip)
      .on_mouse_down("left", stop)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        onClick();
      })
      .child(svg(`${ICONS}/${icon}.svg`).size(13));

  const more = (side, hidden) =>
    h_flex()
      .id(`tab-more-${side}`)
      .h(22)
      .px(7)
      .flex_none()
      .items_center()
      .rounded(11)
      .text_size(11)
      .font_medium()
      .bg(t.raised ?? t.surface)
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(`${hidden.length} more tabs`)
      .tooltip(`${hidden.length} more`)
      .on_mouse_down("left", stop)
      .on_click(() => openMenu(`${hidden.length} more`, overflowMenu(hidden, shown, allPanes)))
      .child(side === "left" ? `‹ ${hidden.length}` : `${hidden.length} ›`);

  const tabItem = (tab) => {
    const lead = tabLead(tab, allPanes);
    const program = lead?.program;
    const name = tabLabel(tab, lead);
    return h_flex()
      .id(`tab-${tab.id}`)
      .h(26)
      .px(10)
      .gap(6)
      .rounded(6)
      .items_center()
      .flex_none()
      .text_size(12)
      .border(1)
      .border_color(tab.active ? t.border : t.chrome)
      .bg(tab.active ? (t.raised ?? t.background) : t.chrome)
      .text_color(tab.active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover))
      .on_size_change(({ width }, cx) => {
        if (view.widths.get(tab.id) === width) return;
        view.widths.set(tab.id, width);
        measure(view, cx);
      })
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        view.pressed = tab.id;
        if (event.click_count === 2) run("tab.rename", { id: tab.id });
      })
      .on_mouse_up("left", () => {
        const fromId = view.pressed;
        view.pressed = null;
        const index = moveIndex(shown, fromId, tab.id);
        if (index !== null) run("tab.move", { id: fromId, index });
        else run("tab.select", { id: tab.id });
      })
      .on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        openMenu(name, tabMenu(tab, space?.id, name));
      })
      .when(Boolean(program?.icon), (el) =>
        el.child(
          program.tint
            ? svg(program.icon).size(13).flex_none().text_color(t.muted)
            : image(program.icon).size(13).flex_none(),
        ),
      )
      .child(div().max_w(170).truncate().child(tab.zoomed ? `${name} Z` : name))
      .when(
        tab.status === "working" || tab.status === "blocked" || tab.status === "done",
        (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])),
      )
      .when(tab.active, (el) =>
        el.child(
          div()
            .id(`tab-close-${tab.id}`)
            .size(16)
            .flex()
            .items_center()
            .justify_center()
            .rounded(4)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .accessibility_label(`Close ${name}`)
            .tooltip(`Close ${name}`)
            .on_mouse_down("left", stop)
            .on_click((_event, cx) => {
              cx.stop_propagation();
              run("tab.close", { id: tab.id });
            })
            .child(svg(`${ICONS}/x.svg`).size(11)),
        ),
      );
  };

  return h_flex()
    .id("factory-tab-row")
    .size_full()
    .min_w(0)
    .px(8)
    .gap(4)
    .items_center()
    .bg(t.chrome)
    .border_b(1)
    .border_color(t.border)
    .on_window_mouse_move((event) => {
      if (event.pressed_button !== "left") view.pressed = null;
    })
    .on_mouse_up("left", () => {
      view.pressed = null;
    })
    .on_scroll_wheel((event, cx) => {
      const action = wheelAction(event.delta.y);
      if (action !== null) run(action);
      measure(view, cx);
    })
    .when(hiddenLeft.length > 0, (el) => el.child(more("left", hiddenLeft)))
    .child(
      h_flex()
        .id("tab-scroll")
        .flex_initial()
        .min_w(0)
        .h_full()
        .gap(3)
        .items_center()
        .overflow_x_scroll()
        .track_scroll(view.scroll)
        .on_size_change((_size, cx) => {
          if (active >= 0) {
            view.scroll.scroll_to_item(active);
            cx.notify();
          }
          measure(view, cx);
        })
        .children(shown.map(tabItem)),
    )
    .when(hiddenRight.length > 0, (el) => el.child(more("right", hiddenRight)))
    .child(
      iconButton("tab-new", "plus", "New tab", () =>
        run("tab.new", space?.id ? { space: space.id } : {}),
      ),
    )
    .child(div().flex_1().h_full());
};
