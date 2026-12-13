/**
 * power: RAM as power, from foreman's factory reading (`power`). In slot
 * `hud.top`, a RAM meter (the share in use, used of total beside it) and a
 * button with the CPU, load and "no power" while the machine is under memory
 * pressure; a RAM figure on each terminal's card
 * with the processes behind it on hover, and a panel the button opens: the RAM
 * history at its levels, the leftover processes in checkouts, and what each
 * project line, task and terminal holds.
 *
 * Every rule (the thresholds, the sizes' text, the ranking, the pressure
 * states, the command that ends a leftover) is the herdr floor's own, shared
 * through `foreman-herdr/power-rules`. The panel shows facts: ending a
 * an orphan leftover is an action on the command card (`Offers`), on its task
 * when its folder is a task's worktree, else on its project. It asks for a
 * second click, and the command signals a pid only while it still carries the
 * name it was read with.
 */
import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { killCommand } from "foreman-herdr/power-rules";
import { Power, type PowerLeftover } from "foreman/power-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { Offers, said, type Offer } from "../command-card/offers.ts";
import {
  GRAPH_H,
  GRAPH_W,
  cardFigures,
  consumerLine,
  graphShapes,
  leftoverLines,
  levelNames,
  machineMeter,
  panelRows,
  type Consumer,
  type Leftover,
} from "./state.ts";

/** What running a command gave: its exit code and what it wrote to stderr. */
export interface Ran {
  readonly code: number;
  readonly stderr: string;
}
/** Runs a program with arguments. The default runs it on this machine. */
export type RunProgram = (
  program: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<Ran, string>;

export const runOnThisMachine: RunProgram = (program, args) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn([program, ...args], { stdout: "ignore", stderr: "pipe" });
      const stderr = await new Response(child.stderr).text();
      return { code: await child.exited, stderr };
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

/**
 * End one leftover with the floor's guarded command; succeeds or fails with the
 * line the command card shows.
 */
export const endLeftover = (
  run: RunProgram,
  one: Pick<PowerLeftover, "pid" | "name">,
): Effect.Effect<string, string> => {
  const [program, args] = killCommand({ pid: one.pid, name: one.name }) as [string, Array<string>];
  const label = `${one.name} ${one.pid}`;
  return run(program, args).pipe(
    Effect.mapError((reason) => `${label}: ${reason}`),
    // Exit 3 is the command's guard: the pid is gone or now belongs to another program.
    Effect.flatMap(({ code, stderr }) =>
      code === 0
        ? Effect.succeed(`ended ${label}`)
        : code === 3
          ? Effect.succeed(`${label} is already gone`)
          : Effect.fail(`${label}: ${stderr.trim()}`),
    ),
  );
};

/**
 * The command-card offers to end leftovers: one per orphan (its folder was
 * removed, so nothing will use it) with a project, on its task when its folder
 * was a task's worktree, else on its project. A heavy run ends by itself, and
 * only its owner can say a running leftover is done, so neither is offered.
 */
export const leftoverOffers = (
  power: typeof Power.Type | null,
  run: RunProgram,
): ReadonlyArray<Offer> =>
  (power?.leftovers ?? []).flatMap((one): ReadonlyArray<Offer> =>
    one.project === null || one.kind !== "orphan"
      ? []
      : [
          {
            key: `power:${one.pid}`,
            label: `end ${one.name} ${one.pid}`,
            target:
              one.task === null
                ? { _tag: "Project", name: one.project }
                : { _tag: "Task", id: one.task, project: one.project },
            confirm: true,
            needsNotes: false,
            disabled: false,
            run: () => endLeftover(run, one).pipe(Effect.map(said)),
          },
        ],
  );

const Message = UiSchema.TaggedEnum({
  Reading: {
    power: Schema.NullOr(Power),
    available: Schema.NullOr(Schema.Finite),
    at: Schema.Finite,
  },
  Open: { open: Schema.Boolean },
  Toggle: {},
  Level: { index: Schema.Int },
  Settled: {},
});

/**
 * The view: `open` is the panel's state, shared by every client and by the
 * palette's command.
 */
export const PowerView = (sources: {
  readonly factory: Stream.Stream<FactoryView>;
  readonly open: SubscriptionRef.SubscriptionRef<boolean>;
}) => {
  const Flip = Command.make("Flip", { args: {} }, () =>
    SubscriptionRef.update(sources.open, (open) => !open).pipe(
      // The flip reaches the view through the shared state's `Open`.
      Effect.map(() => Message.Settled()),
    ),
  );
  return component({
    name: "Power",
    props: Schema.Struct({}),
    model: Schema.Struct({
      power: Schema.NullOr(Power),
      available: Schema.NullOr(Schema.Finite),
      at: Schema.Finite,
      open: Schema.Boolean,
      level: Schema.Int,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      power: null,
      available: null,
      at: 0,
      open: false,
      level: 0,
    }),
    update: ($, message) =>
      Message.match(message, {
        Reading: ({ power, available, at }) => $.evolve({ power, available, at }),
        Open: ({ open }) => $.evolve({ open }),
        Toggle: () => $.run(Flip.make({})),
        Level: ({ index }) => $.evolve({ level: index }),
        Settled: () => $.model,
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        sources.factory.pipe(
          Stream.map((view) =>
            Message.Reading({
              power: view.power,
              available: view.availableMemory,
              at: Date.now(),
            }),
          ),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "open",
        SubscriptionRef.changes(sources.open).pipe(Stream.map((open) => Message.Open({ open }))),
      ),
    ],
    view: (h, model) => {
      const meter = machineMeter(model.power, model.available);
      const power = model.power;
      const figures = cardFigures(power).map((figure) =>
        h.badge().address(figure.address).text(figure.text).role(figure.role).tip(figure.tip),
      );

      const leftoverRow = (one: Leftover) =>
        h.stack(leftoverLines(one).map((line) => h.text(line)));
      const section = <T extends Consumer>(
        title: string,
        rows: { readonly rows: ReadonlyArray<T>; readonly more: number },
        line: (row: T) => string,
      ) =>
        rows.rows.length === 0
          ? null
          : h.stack(
              h.text(title),
              rows.rows.map((row) => h.text(line(row))),
              rows.more > 0 ? h.text(`${rows.more} more`) : null,
            );
      const panel = (power: typeof Power.Type, tip: ReadonlyArray<string>, state: string) => {
        const rows = panelRows(power, model.at);
        return h
          .panel(
            tip.map((line) => h.text(line)),
            h
              .select()
              .options(levelNames(power))
              .selected(model.level)
              .on("select", (event) => Message.Level({ index: event.index })),
            h.shapes().size(GRAPH_W, GRAPH_H).shapes(graphShapes(power, model.level)),
            rows.leftovers.length === 0 && rows.hidden === 0
              ? h.text("nothing runs without a terminal")
              : h.stack(
                  h.text("no input"),
                  rows.leftovers.map(leftoverRow),
                  rows.hidden > 0 ? h.text(`${rows.hidden} more under the minimum size`) : null,
                ),
            section("lines", rows.lines, (row) => consumerLine(row)),
            section("tasks", rows.tasks, (row) => consumerLine(row)),
            section("terminals", rows.terminals, (row) =>
              consumerLine(row, `${row.task ?? row.project ?? row.name}  ${row.name}`),
            ),
            rows.kills === null
              ? h.text("killed for memory: kernel log unreadable")
              : rows.kills.length === 0
                ? null
                : h.stack(
                    h.text("killed for memory"),
                    rows.kills.map((kill) => h.text(kill.line)),
                  ),
          )
          .title(`power: ${state === "ok" ? "grid steady" : state}`)
          .gap(6);
      };

      return h.stack(
        meter === null
          ? h.text("power: no reading").role("muted")
          : h
              .row(
                h
                  .meter()
                  .label("ram")
                  .value(meter.used)
                  .figure(meter.figure)
                  .role(meter.role)
                  .wide(true)
                  .tip(meter.tip.join("\n")),
                h.button().on("click", Message.Toggle()).children(meter.line),
              )
              .gap(12),
        figures,
        model.open && power !== null && meter !== null
          ? panel(power, meter.tip, meter.state)
          : null,
      );
    },
  });
};

/** The plugin; `run` ends a leftover, and a test passes one that touches no process. */
export const powerPlugin = (run: RunProgram = runOnThisMachine) =>
  definePlugin({
    id: "power",
    inject: { factory: Factory, offers: Offers },
    activate: (context, { factory, offers }) =>
      Effect.gen(function* () {
        yield* offers.offer(factory.pipe(Stream.map((view) => leftoverOffers(view.power, run))));
        const open = yield* SubscriptionRef.make(false);
        yield* context.command({
          id: "toggle",
          title: "power: show or hide the RAM panel",
          run: SubscriptionRef.update(open, (shown) => !shown).pipe(Effect.as(Option.none())),
        });
        yield* context.view(viewOf("power", "hud.top", "Power", PowerView({ factory, open })));
      }),
  });

export default powerPlugin();
