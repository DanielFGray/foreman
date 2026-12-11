// Small pieces the Foreman pane's views draw.
import { div, image, PathBuilder, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { buttonFill, buttonHover, fade } from "./style.js";

// Every wire as one stroked path over the whole drawing, with its label at its
// anchor. Across, a label sits above its level stretch. Down, it sits on its
// line as a tag, so the line reads as passing behind it.
export const wiresLayer = (drawing, z, t) => {
  const layer = div().absolute().left(0).top(0).size_full();
  const paths = drawing.wires.map((wire) => {
    const [first, ...rest] = wire.points;
    // A back wire runs against the flow, so it draws dashed.
    let path = PathBuilder.stroke(1.5);
    if (wire.back) path = path.dash_array([4 * z, 3 * z]);
    path = path.move_to(first[0] * z, first[1] * z);
    for (const [x, y] of rest) path = path.line_to(x * z, y * z);
    return window.paint_path(path.build(), t.border).absolute().left(0).top(0).size_full();
  });
  const down = drawing.flow === "down";
  const labels = drawing.wires
    .filter((wire) => wire.label !== "")
    .map((wire) =>
      div()
        .absolute()
        .left(wire.anchor[0] * z - 50 * z)
        .top(wire.anchor[1] * z - (down ? 7 : 14) * z)
        .w(100 * z)
        .flex()
        .justify_center()
        .child(
          div()
            .text_size(10 * z)
            .text_color(t.muted)
            .when(down, (el) =>
              el
                .px(3 * z)
                .rounded(3)
                .bg(t.canvas),
            )
            .child(wire.label),
        ),
    );
  return layer.children([...paths, ...labels]);
};

// The floor has three levels, each a step apart: the canvas, cards on it
// (`card`) and buttons on a card (`button`). `tag` and `row` are the two things
// that must not read as either.

// A clickable control: a filled shape with no edge, so it cannot pass for a card.
// `kind` is plain, primary, danger or selected; `armed` fills a danger button
// that waits for a second click.
export const button = (t, id, label, onClick, { kind = "plain", armed = false } = {}) => {
  const primary = kind === "primary";
  const loud = kind === "selected" || (kind === "danger" && armed);
  const fill = primary
    ? (t.solid ?? t.accent)
    : kind === "selected"
      ? t.accent
      : loud
        ? t.blocked
        : buttonFill(t);
  const ink = primary
    ? (t.solid_foreground ?? t.accent_foreground)
    : kind === "selected"
      ? t.accent_foreground
      : kind === "danger"
        ? armed
          ? t.canvas
          : t.blocked
        : t.foreground;
  return div()
    .id(id)
    .px(6)
    .py(2)
    .rounded(5)
    .bg(fill)
    .text_color(ink)
    .cursor_pointer()
    .hover((s) =>
      s.bg(
        loud
          ? fill
          : primary
            ? fade(fill, 0.85)
            : kind === "danger"
              ? fade(t.blocked, 0.3)
              : buttonHover(t),
      ),
    )
    .active((s) => s.bg(loud ? fill : primary ? fade(fill, 0.7) : fade(t.accent, 0.5)))
    .on_click((_event, cx) => onClick(cx))
    .child(label);
};

// The mod's folder under the app root, where `svg` resolves paths.
const ICONS = "mods/factory/icons";

// A button that shows one of the mod's icons (`icons/<icon>.svg`) in place of
// a label. `tip` is both its tooltip and its accessibility label: an icon says
// nothing to a reader without one.
export const iconButton = (t, id, icon, tip, onClick, options) =>
  button(t, id, svg(`${ICONS}/${icon}.svg`).size(12).flex_none(), onClick, options)
    .flex_none()
    .accessibility_label(tip)
    .tooltip(tip);

// A button under its old name: a label, an id, a click.
export const chip = (t, label, id, onClick, options) => button(t, id, label, onClick, options);

// One choice among a few, the current one marked.
export const picker = (t, label, choices, current, onPick) =>
  h_flex()
    .flex_wrap()
    .gap(6)
    .items_center()
    .child(div().w(64).text_color(t.muted).child(label))
    .children(
      choices.map((choice) =>
        button(
          t,
          `${label}-${choice}`,
          choice,
          (cx) => {
            if (choice !== current) onPick(choice, cx);
          },
          { kind: choice === current ? "selected" : "plain" },
        ),
      ),
    );

// A box on the canvas. Clickable when `onClick` is given: it hovers to a faded
// accent edge, and a selected one keeps the full accent edge.
export const card = (t, id, { onClick, selected = false } = {}) =>
  div()
    .when(id !== null, (el) => el.id(id))
    .bg(t.surface)
    .border(1)
    .border_color(selected ? t.accent : t.border)
    .rounded(8)
    .shadow_xs()
    .when(onClick !== undefined, (el) =>
      el
        .cursor_pointer()
        .when(!selected, (e) => e.hover((s) => s.border_color(fade(t.accent, 0.55))))
        .on_click((event, cx) => onClick(event, cx)),
    );

// A label that reads what it says and offers no click: colour only, a faint wash.
export const tag = (t, label, colour = t.muted) =>
  div().px(5).rounded(4).bg(fade(colour, 0.12)).text_color(colour).child(label);

// A full-width clickable line in a list.
export const row = (t, id, onClick) =>
  div()
    .id(id)
    .w_full()
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((event, cx) => onClick(event, cx));

// A wire's way out of its block in words: its label, or the port foreman names it by.
export const portName = (wire) =>
  wire.label || (typeof wire.port === "number" ? `route ${wire.port}` : String(wire.port));

// A strip of small chips, one per terminal that is not a task's agent
// (`handsOf` in `floor.js`): the status as a dot and the border colour (a
// hover rings it in the accent), the terminal's name, how long its state has
// lasted, and its RAM badge. A click calls `onOpen`; a right-click calls
// `onMenu` (it opens the chip's menu, `menu.js`). Hovering calls `onHover` and
// shows `preview(chip)`, the terminal's last screen lines, under the tooltip; `age(chip)` is how long its state has lasted.
// `tail`, when given, is an element that ends the row (a card's start button).
export const handStrip = (t, chips, z, { onOpen, onMenu, onHover, preview, badges, age, tail = null }) =>
  h_flex()
    .flex_wrap()
    .items_center()
    .gap(4 * z)
    .children(
      chips.map((chip) => {
        const colour = statusColour(t, chip.status);
        const badge = badges?.get(chip.terminal);
        const since = age(chip);
        const screen = preview(chip);
        return v_flex()
          .id(`hand-${chip.terminal}`)
          .gap(1 * z)
          .px(5 * z)
          .py(1 * z)
          .rounded(4)
          .border(1)
          .border_color(colour)
          .text_size(10 * z)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).border_color(t.accent))
          .tooltip(
            `${chip.title}\n${chip.folder}${since === "" ? "" : `\n${chip.status} for ${since}`}${badge === undefined ? "" : `\n${badge.tip}`}\nright-click: menu${screen === "" ? "" : `\n\n${screen}`}`,
          )
          .on_hover((hovered) => {
            if (hovered) onHover(chip);
          })
          .on_mouse_down("right", (_event, cx) => {
            cx.stop_propagation();
            onMenu(chip, cx);
          })
          .on_click((_event, cx) => onOpen(chip, cx))
          .child(
            h_flex()
              .items_center()
              .gap(3 * z)
              .child(div().size(6 * z).rounded(3).bg(colour))
              .when(chip.icon !== null, (el) =>
                el.child(
                  chip.tint
                    ? svg(chip.icon).size(11 * z).text_color(t.foreground)
                    : image(chip.icon).w(11 * z).h(11 * z),
                ),
              )
              .child(div().max_w(120 * z).truncate().text_color(t.foreground).child(chip.name))
              .when(since !== "", (el) => el.child(since))
              .when(badge !== undefined, (el) =>
                el.child(div().text_color(toneColour(t, badge.tone)).child(badge.text)),
              ),
          )
          .when(chip.doing !== "" && chip.doing !== chip.name, (el) =>
            el.child(div().max_w(160 * z).truncate().child(chip.doing)),
          );
      }),
    )
    .when(tail !== null, (el) => el.child(tail));

// A RAM badge's colour for its tone (`toneOf` in `power.js`).
export const toneColour = (t, tone) => (tone === "hot" ? t.blocked : tone === "warm" ? t.idle : t.muted);

// A herdr agent status's colour in the theme.
export const statusColour = (t, status) => {
  switch (status) {
    case "working":
      return t.working;
    case "blocked":
      return t.blocked;
    case "done":
      return t.done;
    default:
      return t.idle;
  }
};

// A token state's colour in the theme.
export const stateColour = (t, state) => {
  switch (state) {
    case "running":
      return t.working;
    case "blocked":
      return t.blocked;
    case "landed":
    case "ended":
      return t.done;
    case "parked":
    case "gone":
    case "idle":
      return t.idle;
    default:
      return t.muted;
  }
};
