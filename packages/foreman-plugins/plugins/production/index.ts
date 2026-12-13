/**
 * production: what each kind of step turned out over a range, what each model
 * spent doing it, the runs that failed, and each block's rate: the herdr
 * floor's production tab, as an overlay (slot `hud.overlay`). Alt+P or the
 * command palette's "production" shows and hides it, and Escape hides it.
 *
 * It asks `foreman serve` for the `Production` reading when it opens, again
 * when a range, launcher or project filter changes, and every minute while it
 * is open. An answer to an older question than the latest is dropped, and a
 * failure keeps the last answer. Every rule (the rows, the numbers, the graph's
 * scale, the colours) is the floor's own, shared through `foreman-herdr/chart-rules`.
 * Pick rows to draw their lines; the production and consumption sides each
 * have their own scale.
 */
import { Duration, Effect, Option, Schema, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { INITIAL_PICKS, toggled } from "foreman-herdr/chart-rules";
import { ProductionQuery, ProductionView } from "foreman/production-view";
import { Production, type AskProduction } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import {
  GRAPH_H,
  GRAPH_W,
  LAUNCHERS,
  LIST_ROWS,
  MEASURES,
  RANGES,
  SPARK_H,
  SPARK_W,
  TOP,
  BOTTOM,
  blockLines,
  detail,
  graphShapes,
  rowRole,
  rowText,
  rowsOf,
  sparkShapes,
  type Row,
} from "./state.ts";

/** How often an open tab asks again. */
export const REFRESH = Duration.minutes(1);

const Measure = Schema.Literals(MEASURES);

const Message = UiSchema.TaggedEnum({
  Open: { open: Schema.Boolean },
  Tick: {},
  Range: { index: Schema.Int },
  Launcher: { index: Schema.Int },
  Project: { index: Schema.Int },
  Measure: { index: Schema.Int },
  Pick: { key: Schema.String },
  Answered: {
    ask: Schema.Int,
    view: Schema.NullOr(ProductionView),
    failed: Schema.NullOr(Schema.String),
  },
  Close: {},
  Flip: {},
  Settled: {},
});

/** The tab, over `ask` (the `Production` call) and `open` (shown or hidden, shared by every client). */
export const ProductionTab = (sources: {
  readonly ask: AskProduction;
  readonly open: SubscriptionRef.SubscriptionRef<boolean>;
}) => {
  const Fetch = Command.make(
    "Fetch",
    { args: { ask: Schema.Int, query: ProductionQuery } },
    ({ ask, query }) =>
      sources.ask(query).pipe(
        Effect.match({
          onSuccess: (view) => Message.Answered({ ask, view, failed: null }),
          onFailure: (failed) => Message.Answered({ ask, view: null, failed }),
        }),
      ),
  );
  const Toggle = Command.make("Toggle", { args: {} }, () =>
    SubscriptionRef.update(sources.open, (open) => !open).pipe(Effect.map(() => Message.Settled())),
  );
  const Hide = Command.make("Hide", { args: {} }, () =>
    SubscriptionRef.set(sources.open, false).pipe(Effect.map(() => Message.Settled())),
  );

  return component({
    name: "Production",
    props: Schema.Struct({}),
    model: Schema.Struct({
      open: Schema.Boolean,
      view: Schema.NullOr(ProductionView),
      failed: Schema.NullOr(Schema.String),
      query: ProductionQuery,
      measure: Measure,
      picked: Schema.Array(Schema.String),
      /** The number of the latest question; an answer to another is stale. */
      ask: Schema.Int,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      open: false,
      view: null,
      failed: null,
      query: { range: "24h", launcher: "all", project: null },
      measure: "cost",
      picked: [...INITIAL_PICKS],
      ask: 0,
    }),
    update: ($, message) => {
      /** Ask again under `query`: the newest question is the only one answered. */
      const askAgain = (query: typeof ProductionQuery.Type) => {
        const ask = $.model.ask + 1;
        return $.evolve({ query, ask }).run(Fetch.make({ ask, query }));
      };
      return Message.match(message, {
        Open: ({ open }) =>
          open === $.model.open
            ? $.model
            : open
              ? askAgain($.model.query).evolve({ open })
              : $.evolve({ open }),
        Tick: () => ($.model.open ? askAgain($.model.query) : $.model),
        Range: ({ index }) => {
          const range = RANGES[index];
          return range === undefined ? $.model : askAgain({ ...$.model.query, range });
        },
        Launcher: ({ index }) => {
          const launcher = LAUNCHERS[index];
          return launcher === undefined ? $.model : askAgain({ ...$.model.query, launcher });
        },
        Project: ({ index }) => {
          // Index 0 is "all"; the rest are the projects the last answer named.
          const project = index === 0 ? null : ($.model.view?.projects[index - 1] ?? null);
          return askAgain({ ...$.model.query, project });
        },
        // The measure only re-reads the answer already held.
        Measure: ({ index }) => {
          const measure = MEASURES[index];
          return measure === undefined ? $.model : $.evolve({ measure });
        },
        Pick: ({ key }) => $.evolve({ picked: [...toggled(new Set($.model.picked), key)] }),
        Answered: ({ ask, view, failed }) =>
          ask !== $.model.ask
            ? $.model
            : view === null
              ? $.evolve({ failed })
              : $.evolve({ view, failed: null }),
        Close: () => $.run(Hide.make({})),
        Flip: () => $.run(Toggle.make({})),
        Settled: () => $.model,
      });
    },
    subscriptions: () => [
      Subscription.make(
        "open",
        SubscriptionRef.changes(sources.open).pipe(Stream.map((open) => Message.Open({ open }))),
      ),
      Subscription.make("refresh", Stream.tick(REFRESH).pipe(Stream.map(() => Message.Tick()))),
    ],
    view: (h, model) => {
      const toggle = h.key().chord("alt+p").on("press", Message.Flip());
      if (!model.open) return toggle;
      const picked = new Set(model.picked);
      const view = model.view;
      const { production, consumption } = rowsOf(view, model.measure);

      const filter = (
        label: string,
        options: ReadonlyArray<string>,
        selected: number,
        send: (index: number) => typeof Message.Type,
      ) =>
        h.row(
          h.text(label),
          h
            .select()
            .options(options)
            .selected(selected)
            .on("select", (event) => send(event.index)),
        );
      const listRow = (row: Row) =>
        h.row(
          h
            .shapes()
            .size(10, 10)
            .shapes([{ _tag: "Rect", x: 0, y: 0, w: 10, h: 10, fill: rowRole(row.key) }]),
          h
            .button()
            .on("click", Message.Pick({ key: row.key }))
            .children(rowText(row, picked.has(row.key))),
          h.shapes().size(SPARK_W, SPARK_H).shapes(sparkShapes(row)),
        );
      const list = (title: string, rows: ReadonlyArray<Row>) =>
        h.stack(
          h.text(title),
          rows.slice(0, LIST_ROWS).map(listRow),
          rows.length === 0 ? h.text("none in range") : null,
          rows.length > LIST_ROWS ? h.text(`${rows.length - LIST_ROWS} more`) : null,
        );
      const blocks = blockLines(view);

      return h
        .panel(
          toggle,
          h.key().chord("escape").on("press", Message.Close()),
          filter("range", RANGES, RANGES.indexOf(model.query.range), (index) =>
            Message.Range({ index }),
          ),
          filter("launched by", LAUNCHERS, LAUNCHERS.indexOf(model.query.launcher), (index) =>
            Message.Launcher({ index }),
          ),
          filter(
            "project",
            ["all", ...(view?.projects ?? [])],
            model.query.project === null
              ? 0
              : (view?.projects.indexOf(model.query.project) ?? -1) + 1,
            (index) => Message.Project({ index }),
          ),
          filter("measure", MEASURES, MEASURES.indexOf(model.measure), (index) =>
            Message.Measure({ index }),
          ),
          model.failed === null ? null : h.text(`production: ${model.failed}`),
          view === null && model.failed === null ? h.text("reading production…") : null,
          view === null
            ? null
            : h.stack(
                h
                  .shapes()
                  .size(GRAPH_W, TOP + GRAPH_H + BOTTOM)
                  .shapes(
                    graphShapes(
                      view,
                      [...production, ...consumption],
                      picked,
                      model.measure,
                      model.query.range,
                    ),
                  ),
                h.row(list("production", production), list("consumption", consumption)).gap(16),
                detail(view, picked).map((line) => h.text(line)),
                blocks.length === 0
                  ? null
                  : h.stack(
                      h.text("blocks"),
                      blocks.slice(0, LIST_ROWS).map((line) => h.text(line)),
                      blocks.length > LIST_ROWS
                        ? h.text(`${blocks.length - LIST_ROWS} more`)
                        : null,
                    ),
              ),
        )
        .title("production")
        .gap(6);
    },
  });
};

/** The plugin; it is active while the host is connected to `foreman serve`. */
export default definePlugin({
  id: "production",
  inject: { ask: Production },
  activate: (context, { ask }) =>
    Effect.gen(function* () {
      const open = yield* SubscriptionRef.make(false);
      yield* context.command({
        id: "toggle",
        title: "production: show or hide the tab",
        run: SubscriptionRef.update(open, (shown) => !shown).pipe(Effect.as(Option.none())),
      });
      yield* context.view(
        viewOf("production", "hud.overlay", "Production", ProductionTab({ ask, open })),
      );
    }),
});
