// What the power grid looks like: the floor's RAM badges and side-panel power
// tab, and the window bar's machine meter. The numbers and rules come from
// `power.js`; the state (`level`, `armed`) and the handlers belong to the
// floor's view (`main.js`).
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { card, chip, picker, toneColour } from "./parts.js";
import { seriesPoints } from "./chart.js";
import { strokeOf } from "./production.js";
import { SPARK_HEIGHT, levelName, sparkBars } from "./power.js";

// The mod's folder under the app root, where `svg` resolves paths.
const ICONS = "mods/factory/icons";
const GRAPH_W = 290;
const GRAPH_H = 64;

const stateColour = (t, state) =>
  state === "blackout" ? t.blocked : state === "brownout" ? t.idle : t.working;

// A small RAM figure; hovering shows `entry.tip`, the processes behind it.
export const badgeView = (t, entry, id, size) =>
  div()
    .id(id)
    .text_size(size)
    .text_color(toneColour(t, entry.tone))
    .tooltip(entry.tip)
    .child(entry.text);

// The machine's recent CPU as thin bars, oldest on the left, as herdr-dfg's
// status bar draws it. The bars grow from the left until the history fills.
const cpuSparkline = (t, history) =>
  h_flex()
    .flex_none()
    .items_end()
    .gap(1)
    .h(SPARK_HEIGHT)
    .children(
      sparkBars(history).map(({ height, warm }) =>
        div()
          .w(2)
          .h(height)
          .rounded(0.5)
          .bg(warm ? t.blocked : t.muted),
      ),
    );

// The machine meter in the window bar (`meterOf`): CPU, the "no power" icon
// while the grid is under pressure, RAM used against total, and the load.
export const meterView = (t, meter) =>
  h_flex()
    .id("power-meter")
    .gap(4)
    .items_center()
    .px(4)
    .tooltip(meter.tip)
    .child(div().min_w(48).text_color(t.muted).child(meter.cpu))
    .child(cpuSparkline(t, meter.history))
    .when(meter.state !== "ok", (el) =>
      el.child(svg(`${ICONS}/no-power.svg`).size(13).text_color(stateColour(t, meter.state))),
    )
    .child(
      div()
        .text_color(meter.state === "ok" ? t.muted : stateColour(t, meter.state))
        .child(meter.text),
    )
    .when(meter.load !== null, (el) => el.child(div().ml(4).text_color(t.muted).child(meter.load)));

export const powerPanel = (t, panel, power, state, on) => {
  const levels = power.history.map((one) => levelName(one.stepMs));
  return v_flex()
    .id("power")
    .gap(8)
    .child(div().font_semibold().child("power"))
    .child(
      v_flex()
        .gap(4)
        .child(
          picker(t, "history", levels, levels[state.level], (name, cx) =>
            on.level(levels.indexOf(name), cx),
          ),
        )
        .child(graph(t, power, state.level, state.width ?? GRAPH_W)),
    )
    .child(
      panel.leftovers.length === 0 && panel.hidden === 0
        ? div().text_color(t.muted).text_size(11).child("nothing runs without a terminal")
        : v_flex()
            .gap(4)
            .child(div().font_semibold().child("no input"))
            .children(panel.leftovers.map((one) => leftoverRow(t, one, state.armed, on)))
            .when(panel.hidden > 0, (el) =>
              el.child(
                div()
                  .text_color(t.muted)
                  .text_size(11)
                  .child(`${panel.hidden} more under the minimum size`),
              ),
            ),
    )
    .child(
      section(
        t,
        "lines",
        panel.lines.map((one) => consumer(t, one, one.name)),
      ),
    )
    .child(
      section(
        t,
        "tasks",
        panel.tasks.map((one) => consumer(t, one, one.name)),
      ),
    )
    .child(
      section(
        t,
        "terminals",
        panel.terminals.map((one) =>
          v_flex()
            .id(`power-terminal-${one.name}`)
            .child(consumer(t, one, one.task ?? one.project ?? one.name, one.name))
            .children(
              one.top.map((proc) =>
                h_flex()
                  .gap(6)
                  .pl(10)
                  .text_size(10)
                  .text_color(t.muted)
                  .child(div().flex_1().child(proc.name))
                  .child(div().child(proc.text)),
              ),
            ),
        ),
      ),
    )
    .when(panel.kills === null || panel.kills.length > 0, (el) =>
      el.child(
        section(
          t,
          "killed for memory",
          panel.kills === null
            ? [div().text_color(t.muted).text_size(11).child("kernel log unreadable")]
            : panel.kills.map((kill) => div().text_size(11).text_color(t.blocked).child(kill.line)),
        ),
      ),
    );
};

const section = (t, title, rows) =>
  rows.length === 0
    ? div()
    : card(t, null)
        .flex()
        .flex_col()
        .p(8)
        .gap(3)
        .child(div().font_semibold().child(title))
        .children(rows);

const consumer = (t, row, name, detail = null) =>
  h_flex()
    .gap(6)
    .items_center()
    .child(div().flex_1().child(name))
    .when(detail !== null, (el) => el.child(div().text_size(10).text_color(t.muted).child(detail)))
    .when(row.cpu !== null && row.cpu >= 1, (el) =>
      el.child(
        div()
          .text_size(10)
          .text_color(t.muted)
          .child(`${Math.round(row.cpu)}%`),
      ),
    )
    .child(div().w(40).text_color(toneColour(t, row.tone)).child(row.text));

// The kill button follows the terminal chip's pattern: right-click arms,
// the next click runs.
const leftoverRow = (t, one, armed, on) => {
  const asking = armed === `kill:${one.pid}`;
  return h_flex()
    .gap(6)
    .items_center()
    .child(svg(`${ICONS}/no-input.svg`).size(13).text_color(t.blocked))
    .child(
      v_flex()
        .flex_1()
        .child(div().child(`${one.name}  ${one.text}`))
        .child(
          div()
            .text_size(10)
            .text_color(t.muted)
            .child(`${one.where}${one.age === "" ? "" : `, up ${one.age}`}, pid ${one.pid}`),
        ),
    )
    .child(
      chip(t, asking ? "end?" : "end", `end-${one.pid}`, (cx) => asking && on.end(one, cx), {
        kind: "danger",
        armed: asking,
      })
        .tooltip(`${one.cwd}\nright-click to arm, then click to end`)
        .on_mouse_down("right", (_event, cx) => on.end(one, cx)),
    );
};

// Used memory (accent, scaled to the machine's RAM) and the `some` pressure
// (red, scaled to 100%) over one history level.
const graph = (t, power, level, width) => {
  const points = power.history[level]?.points ?? [];
  const lines = [
    [points.map((p) => p.used), power.machine.total, t.accent],
    [points.map((p) => p.some), 100, t.blocked],
  ];
  return div()
    .relative()
    .w(width)
    .h(GRAPH_H)
    .border_b(1)
    .border_color(t.border)
    .children(
      lines.map(([series, max, colour]) =>
        strokeOf(seriesPoints(series, width, GRAPH_H, max), 1.5, colour),
      ),
    );
};
