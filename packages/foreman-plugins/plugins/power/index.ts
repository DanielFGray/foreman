/**
 * power: RAM as power, from foreman's factory reading (`power`). The top strip
 * has a RAM meter (the share in use, used of total beside it) with the CPU, the
 * load and "no power" while the machine is under memory pressure. A panel in
 * the right dock, open on demand, has the RAM history at its levels, the
 * leftover processes in checkouts, and what each project line, task and
 * terminal holds.
 *
 * Every rule (the thresholds, the sizes' text, the ranking, the pressure
 * states, the command that ends a leftover) is the herdr floor's own, shared
 * through `foreman-herdr/power-rules`. The panel shows facts: ending an orphan
 * leftover is an action on the command card (`Offers`), on its task when its
 * folder is a task's worktree, else on its project. It asks for a second click,
 * and the command signals a pid only while it still carries the name it was
 * read with.
 */
import { Clock, Effect, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { killCommand } from "foreman-herdr/power-rules";
import { Power, type PowerLeftover } from "foreman/power-view";
import { definePlugin } from "trellis";
import { component, panel, Panels } from "trellis/panels";
import { Factory } from "../../src/foreman-client.ts";
import { Offers, said, type Offer } from "../../src/offers.ts";
import type { Selectable } from "../../src/selection.ts";
import {
  GRAPH_H,
  GRAPH_W,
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
 * The offers to end the leftovers of `selected`: one per orphan (its folder was
 * removed, so nothing will use it), on its task when its folder was a task's
 * worktree, else on its project. A heavy run ends by itself, and only its owner
 * can say a running leftover is done, so neither is offered.
 */
export const leftoverOffers = (
  power: typeof Power.Type | null,
  selected: Selectable,
  run: RunProgram,
): ReadonlyArray<Offer> =>
  (power?.leftovers ?? [])
    .filter(
      (one) =>
        one.kind === "orphan" &&
        (selected._tag === "Task"
          ? one.task === selected.id
          : one.task === null && one.project === selected.name),
    )
    .map((one) => ({
      key: `power:${one.pid}`,
      label: `end ${one.name} ${one.pid}`,
      confirm: true,
      needsNotes: false,
      disabled: false,
      run: () => endLeftover(run, one).pipe(Effect.map(said)),
    }));

const Reading = {
  power: Schema.NullOr(Power),
  available: Schema.NullOr(Schema.Finite),
  at: Schema.Finite,
};
const NO_READING = { power: null, available: null, at: 0 };

const readings = (factory: Stream.Stream<FactoryView>) =>
  factory.pipe(
    Stream.mapEffect((view) =>
      Effect.map(Clock.currentTimeMillis, (at) => ({
        power: view.power,
        available: view.availableMemory,
        at,
      })),
    ),
    // A reading that stops flowing is the plugin deactivating, not a failure to show.
    Stream.catchCause(() => Stream.empty),
  );

const MeterMessage = UiSchema.TaggedEnum({ Reading });

/** The machine's meter: the RAM in use, the CPU and the load. */
export const PowerMeter = (factory: Stream.Stream<FactoryView>) =>
  component({
    name: "PowerMeter",
    props: Schema.Struct({}),
    model: Schema.Struct(Reading),
    message: MeterMessage,
    events: Schema.Never,
  }).make({
    init: () => NO_READING,
    update: ($, message) =>
      MeterMessage.match(message, { Reading: (reading) => $.evolve(reading) }),
    subscriptions: () => [
      Subscription.make("factory", readings(factory).pipe(Stream.map(MeterMessage.Reading))),
    ],
    view: (h, model) => {
      const meter = machineMeter(model.power, model.available);
      if (meter === null) return h.text("power: no reading").role("muted");
      return h
        .row(
          h
            .meter()
            .label("ram")
            .value(meter.used)
            .figure(meter.figure)
            .role(meter.role)
            .wide(true)
            .tip(meter.tip.join("\n")),
          h.text(meter.line),
        )
        .gap(12);
    },
  });

const PanelMessage = UiSchema.TaggedEnum({ Reading, Level: { index: Schema.Int } });

/** What holds the machine's RAM, and its history. */
export const PowerPanel = (factory: Stream.Stream<FactoryView>) =>
  component({
    name: "PowerPanel",
    props: Schema.Struct({}),
    model: Schema.Struct({ ...Reading, level: Schema.Int }),
    message: PanelMessage,
    events: Schema.Never,
  }).make({
    init: () => ({ ...NO_READING, level: 0 }),
    update: ($, message) =>
      PanelMessage.match(message, {
        Reading: (reading) => $.evolve(reading),
        Level: ({ index }) => $.evolve({ level: index }),
      }),
    subscriptions: () => [
      Subscription.make("factory", readings(factory).pipe(Stream.map(PanelMessage.Reading))),
    ],
    view: (h, model) => {
      const power = model.power;
      const meter = machineMeter(power, model.available);
      if (power === null || meter === null) return h.text("power: no reading").role("muted");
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
      const rows = panelRows(power, model.at);
      return h
        .panel(
          meter.tip.map((line) => h.text(line)),
          h
            .select()
            .options(levelNames(power))
            .selected(model.level)
            .on("select", (event) => PanelMessage.Level({ index: event.index })),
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
        .title(`power: ${meter.state === "ok" ? "grid steady" : meter.state}`)
        .gap(6);
    },
  });

/** The plugin; `run` ends a leftover, and a test passes one that touches no process. */
export const powerPlugin = (run: RunProgram = runOnThisMachine) =>
  definePlugin({
    id: "power",
    inject: { factory: Factory, offers: Offers, panels: Panels },
    activate: ({ factory, offers, panels }) =>
      Effect.gen(function* () {
        yield* offers.add((selected) =>
          factory.pipe(Stream.map((view) => leftoverOffers(view.power, selected, run))),
        );
        yield* panels.add(
          panel({ name: "meter", slot: "top", title: "Memory" }, PowerMeter(factory)),
        );
        yield* panels.add(
          panel(
            { name: "panel", slot: "right", title: "Power", onDemand: true },
            PowerPanel(factory),
          ),
        );
      }),
  });

export default powerPlugin();
