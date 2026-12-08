// The production tab's page: filters, the big graph, the two lists and the
// detail of the picked rows. What it draws comes from `chart.js`; the state
// (`page`) and the handlers belong to the floor's view (`main.js`).
import { div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { picker } from "./parts.js";
import {
  LAUNCHERS,
  MEASURES,
  RANGES,
  colorName,
  consumptionRows,
  coverageText,
  detailLines,
  graphLines,
  productionRows,
  seriesPoints,
  timeLabel,
} from "./chart.js";

const GRAPH_W = 760;
const GRAPH_H = 220;
const SPARK_W = 90;
const SPARK_H = 18;

/**
 * `page` is `{ view, failed, range, launcher, project, measure, picked }`;
 * `on` has `range`, `launcher`, `project`, `measure` (each `(value, cx)`) and
 * `toggle(key, cx)`.
 */
export const productionPage = (t, page, on) => {
  const view = page.view;
  const production = productionRows(view);
  const consumption = consumptionRows(view, page.measure);
  return v_flex()
    .id("production")
    .size_full()
    .overflow_y_scroll()
    .p(16)
    .gap(12)
    .child(filters(t, page, on))
    .when(page.failed !== null, (el) =>
      el.child(div().text_color(t.blocked).child(`production: ${page.failed}`)),
    )
    .when(view === null && page.failed === null, (el) =>
      el.child(div().text_color(t.muted).child("reading production…")),
    )
    .when(view !== null, (el) =>
      el
        .child(graph(t, page, [...production, ...consumption]))
        .child(
          h_flex()
            .gap(16)
            .items_start()
            .child(list(t, "production", production, page.picked, on))
            .child(list(t, "consumption", consumption, page.picked, on)),
        )
        .child(
          v_flex()
            .gap(2)
            .children(
              detailLines(view, page.picked).map((line) => div().text_color(t.muted).child(line)),
            ),
        ),
    );
};

const filters = (t, page, on) =>
  v_flex()
    .gap(4)
    .child(picker(t, "range", RANGES, page.range, on.range))
    .child(picker(t, "launched by", LAUNCHERS, page.launcher, on.launcher))
    .child(
      picker(
        t,
        "project",
        ["all", ...(page.view?.projects ?? [])],
        page.project ?? "all",
        (choice, cx) => on.project(choice === "all" ? null : choice, cx),
      ),
    )
    .child(picker(t, "measure", MEASURES, page.measure, on.measure));

// The picked rows' lines over the range, one colour per row, with the y max
// at the top left and the range's ends underneath.
const graph = (t, page, rows) => {
  const view = page.view;
  const { lines, labels } = graphLines(rows, page.picked, page.measure, GRAPH_W, GRAPH_H);
  const frame = div()
    .relative()
    .w(GRAPH_W)
    .h(GRAPH_H)
    .border_b(1)
    .border_l(1)
    .border_color(t.border)
    .children(lines.map((line) => strokeOf(line.points, 1.5, t[colorName(line.key)])));
  return v_flex()
    .gap(2)
    .child(
      h_flex()
        .gap(10)
        .text_size(11)
        .text_color(t.muted)
        .child(div().child(labels.length === 0 ? "nothing picked" : `max ${labels.join(" · ")}`))
        .children(
          lines.map((line) =>
            h_flex()
              .gap(4)
              .items_center()
              .child(div().w(8).h(8).bg(t[colorName(line.key)]))
              .child(div().child(line.name)),
          ),
        ),
    )
    .child(frame)
    .child(
      h_flex()
        .w(GRAPH_W)
        .justify_between()
        .text_size(11)
        .text_color(t.muted)
        .child(div().child(timeLabel(view.from, page.range)))
        .child(div().child(timeLabel(view.to, page.range))),
    );
};

const list = (t, title, rows, picked, on) =>
  v_flex()
    .flex_1()
    .gap(2)
    .child(div().font_semibold().child(title))
    .children(rows.map((row) => listRow(t, row, picked.has(row.key), on)))
    .when(rows.length === 0, (el) => el.child(div().text_color(t.muted).child("none in range")));

const listRow = (t, row, isPicked, on) => {
  const color = t[colorName(row.key)];
  const short = coverageText(row.coverage);
  return h_flex()
    .id(`row-${row.key}`)
    .gap(8)
    .items_center()
    .px(4)
    .py(2)
    .rounded(4)
    .hover((s) => s.bg(t.hover))
    .on_click((_event, cx) => on.toggle(row.key, cx))
    .child(
      div()
        .w(10)
        .h(10)
        .flex_none()
        .border(1)
        .border_color(color)
        .when(isPicked, (el) => el.bg(color)),
    )
    .child(div().flex_1().child(row.name))
    .child(div().w(60).child(row.total))
    .child(div().w(70).text_color(t.muted).child(row.second))
    .child(spark(row.series, color))
    .when(short !== null, (el) => el.child(div().text_color(t.idle).text_size(11).child(short)));
};

const spark = (series, color) => {
  const max = Math.max(0, ...series);
  return div()
    .relative()
    .flex_none()
    .w(SPARK_W)
    .h(SPARK_H)
    .child(strokeOf(seriesPoints(series, SPARK_W, SPARK_H, max), 1, color));
};

export const strokeOf = (points, width, color) => {
  if (points.length === 0) return div();
  const [first, ...rest] = points;
  let path = PathBuilder.stroke(width).move_to(first[0], first[1]);
  for (const [x, y] of rest) path = path.line_to(x, y);
  return window.paint_path(path.build(), color).absolute().left(0).top(0).size_full();
};
