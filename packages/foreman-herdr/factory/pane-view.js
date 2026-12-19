// The pane header (`part: "pane"`), drawn once over each pane of a tab: the
// pane's name, folder and branch, its status, and on hover its split, zoom and
// close buttons. A right-click opens the pane's menu (`pane.js`) through the
// factory's menu popup. Adapted from the sheet-pane mod of herdr-app, as copied
// into the herdr-dfg layout set (Apache-2.0; see NOTICE).
import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { home, panes, props, run, terminals, theme } from "herdr";
import { openMenuPopup } from "./menu-view.js";
import { folderOf, headerInk, paneMenu, paneName } from "./pane.js";

const ICONS = "mods/factory/icons";

export const initPane = (view) => {
  view.hovered = false;
};

const button = (t, id, icon, command, args) =>
  div()
    .id(id)
    .p(3)
    .rounded(4)
    .text_color(t.dim)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => {
      cx.stop_propagation();
      run(command, args);
    })
    .child(svg(`${ICONS}/${icon}.svg`).size(14));

// A program's icon, tinted to the header's ink when the program asks for it.
const programIcon = (program, size, color) => {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
};

export const paneView = (base, view) => {
  const p = panes().find((x) => x.pane === props()?.pane);
  if (!p) return div();
  const background = p.program_background;
  const t = background ? headerInk(base, background) : base;
  const name = paneName(p);
  const terminal = terminals().find((x) => x.address === p.terminal);
  const parent = terminal?.parent ? terminals().find((x) => x.address === terminal.parent) : null;
  const pic = programIcon(p.program, 14, p.focused ? t.foreground : t.dim);
  const st = p.status;
  return h_flex()
    .id(`pane-head-${p.pane}`)
    .size_full()
    .px(14)
    .gap(8)
    .items_center()
    .when(!background, (el) => el.bg(t.background))
    .text_size(12.5)
    .on_hover((hovered, cx) => {
      view.hovered = hovered;
      cx.notify();
    })
    .on_click(() => run("pane.focus", { pane: p.pane }))
    .on_mouse_down("right", (_e, cx) => {
      cx.stop_propagation();
      openMenuPopup(
        name,
        paneMenu({
          pane: p.pane,
          terminal: p.terminal,
          name,
          inTab: true,
          toProgram: terminal?.labels?.["herdr.right-click"] === "program",
          parent: parent ? parent.name || parent.address : null,
        }),
      );
    })
    .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
    .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
    .when(p.zoomed, (el) =>
      el.child(
        h_flex()
          .id(`ph-zoomed-${p.pane}`)
          .flex_none()
          .h(20)
          .px(7)
          .gap(5)
          .items_center()
          .rounded(6)
          .bg(`${t.accent}24`)
          .text_size(11)
          .font_medium()
          .text_color(t.accent)
          .cursor_pointer()
          .hover((s) => s.bg(`${t.accent}38`))
          .tooltip("Show all panes")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            run("pane.zoom", { pane: p.pane });
          })
          .child(svg(`${ICONS}/unzoom.svg`).size(12))
          .child(`Zoomed · ${panes().filter((o) => o.tab === p.tab).length} panes`),
      ),
    )
    .child(
      div()
        .flex_1()
        .truncate()
        .text_color(t.dim)
        .child(p.branch ? `${folderOf(p.cwd, home())} · ${p.branch}` : folderOf(p.cwd, home())),
    )
    .when(st === "working", (el) => el.child(svg(`${ICONS}/spinner.svg`).size(12).flex_none().text_color(t.working).spin(900)))
    .when(st === "blocked", (el) =>
      el.child(
        div()
          .flex_none()
          .px(6)
          .h(18)
          .flex()
          .items_center()
          .rounded(5)
          .bg(`${t.blocked}26`)
          .text_size(10.5)
          .font_semibold()
          .text_color(t.blocked)
          .child("Needs you"),
      ),
    )
    .when(st === "done", (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
    .when(view.hovered, (el) =>
      el
        .child(button(t, `ph-r-${p.pane}`, "split-right", "pane.split", { direction: "right", pane: p.pane }))
        .child(button(t, `ph-d-${p.pane}`, "split-down", "pane.split", { direction: "down", pane: p.pane }))
        .child(button(t, `ph-z-${p.pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane: p.pane }))
        .child(button(t, `ph-x-${p.pane}`, "x", "pane.close", { pane: p.pane })),
    );
};
