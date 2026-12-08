// Small pieces the Foreman pane's views draw.
import { div, image, PathBuilder, svg } from "gpui-kit";
import { h_flex } from "gpui-base";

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

export const chip = (t, label, id, onClick) =>
  div()
    .id(id)
    .px(6)
    .rounded(4)
    .border(1)
    .border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .on_click((_event, cx) => onClick(cx))
    .child(label);

// One choice among a few, the current one marked.
export const picker = (t, label, choices, current, onPick) =>
  h_flex()
    .flex_wrap()
    .gap(6)
    .items_center()
    .child(div().w(64).text_color(t.muted).child(label))
    .children(
      choices.map((choice) =>
        div()
          .id(`${label}-${choice}`)
          .px(6)
          .rounded(4)
          .border(1)
          .border_color(choice === current ? t.accent : t.border)
          .text_color(choice === current ? t.accent : t.foreground)
          .hover((s) => s.bg(t.hover))
          .on_click((_event, cx) => {
            if (choice !== current) onPick(choice, cx);
          })
          .child(choice),
      ),
    );

// A wire's way out of its block in words: its label, or the port foreman names it by.
export const portName = (wire) =>
  wire.label || (typeof wire.port === "number" ? `route ${wire.port}` : String(wire.port));

// A strip of small chips, one per terminal that is not a task's agent
// (`handsOf` in `floor.js`): the program's icon, else its name, with the
// terminal's status as the colour of its border and dot. A click opens the
// terminal in a window; the tooltip gives its title and folder. A right-click
// calls `onEnd` (the caller arms, then ends the terminal on the second click);
// the chip whose terminal is `armed` asks "end?" and a click on it calls `onEnd`.
export const handStrip = (t, chips, z, onOpen, { armed, onEnd, badges }) =>
  h_flex()
    .flex_wrap()
    .items_center()
    .gap(4 * z)
    .children(
      chips.map((chip) => {
        const asking = armed === chip.terminal;
        const colour = asking ? t.blocked : statusColour(t, chip.status);
        const badge = badges?.get(chip.terminal);
        return h_flex()
          .id(`hand-${chip.terminal}`)
          .items_center()
          .gap(3 * z)
          .px(5 * z)
          .rounded(4)
          .border(1)
          .border_color(colour)
          .text_size(10 * z)
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover))
          .tooltip(
            `${chip.title}\n${chip.folder}${badge === undefined ? "" : `\n${badge.tip}`}\nright-click: end this terminal`,
          )
          .on_mouse_down("right", (_event, cx) => onEnd(chip, cx))
          .on_click((_event, cx) => (asking ? onEnd(chip, cx) : onOpen(chip, cx)))
          .child(div().size(6 * z).rounded(3).bg(colour))
          .child(
            asking
              ? "end?"
              : chip.icon === null
              ? chip.program
              : chip.tint
                ? svg(chip.icon).size(11 * z).text_color(t.foreground)
                : image(chip.icon).w(11 * z).h(11 * z),
          )
          .when(badge !== undefined && !asking, (el) =>
            el.child(div().text_color(toneColour(t, badge.tone)).child(badge.text)),
          );
      }),
    );

// A RAM badge's colour for its tone (`toneOf` in `power.js`).
export const toneColour = (t, tone) => (tone === "hot" ? t.blocked : tone === "warm" ? t.idle : t.muted);

const statusColour = (t, status) => {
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
