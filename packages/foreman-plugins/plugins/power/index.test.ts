import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { POWER as FIXTURE } from "foreman-herdr/power-fixture";
import { Power } from "foreman/power-view";
import { until } from "foreman/test-wait";
import { said } from "../../src/offers.ts";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
import { reading } from "../dashboard/fixtures.ts";
import {
  endLeftover,
  leftoverOffers,
  PowerMeter,
  PowerPanel,
  type Ran,
  type RunProgram,
} from "./index.ts";

const POWER = Schema.decodeUnknownSync(Power)(FIXTURE);
const readings = Stream.make({ ...reading([]), power: POWER, availableMemory: 2 * 1024 ** 3 });
/** The task whose worktree the fixture's orphan was left in. */
const task: Selectable = { _tag: "Task", id: "ts-9f01aa", project: "foreman" };

/** A runner that records what it was asked to run and answers `answer`; nothing runs. */
const recording = (answer: Ran = { code: 0, stderr: "" }) => {
  const ran: Array<[string, ReadonlyArray<string>]> = [];
  const run: RunProgram = (program, args) => Effect.sync(() => (ran.push([program, args]), answer));
  return { ran, run };
};

it.live("the meter says what the machine holds, with the pressure state in words", () =>
  Effect.gen(function* () {
    const meter = yield* drawn(PowerMeter(readings));
    yield* until(() => meter.elements("meter").length === 1);
    expect(meter.elements("meter")[0]?.props).toMatchObject({
      label: "ram",
      figure: "13 GB/15 GB",
      role: "status_blocked",
    });
    expect(meter.line()).toBe("cpu 42%  no power  load 9.80");
  }),
);

it.live("the panel lists what runs with no terminal, and its graph follows the picked range", () =>
  Effect.gen(function* () {
    const panel = yield* drawn(PowerPanel(readings));
    yield* until(() => panel.elements("shapes").length === 1);
    expect(panel.texts()).toContain("no input");
    expect(panel.texts().some((line) => line.startsWith("bun  3.4 GB"))).toBe(true);
    const graph = () => JSON.stringify(panel.elements("shapes")[0]?.props["shapes"]);
    const before = graph();
    expect(panel.elements("select")[0]?.send("select", { index: 1 })).toBe(true);
    yield* until(() => graph() !== before, "the graph of the other range");
  }),
);

describe("ending a leftover from the command card", () => {
  it.live(
    "each leftover is an offer on its task, asking twice, that runs the floor's guarded command",
    () =>
      Effect.gen(function* () {
        const { ran, run } = recording();
        const offers = leftoverOffers(POWER, task, run);
        expect(offers.map((offer) => [offer.label, offer.confirm])).toEqual([
          ["end bun 455310", true],
        ]);
        expect(leftoverOffers(POWER, { _tag: "Project", name: "foreman" }, run)).toEqual([]);
        expect(yield* offers[0]!.run("")).toEqual(said("ended bun 455310"));
        expect(ran).toHaveLength(1);
        const [program, args] = ran[0] ?? ["", []];
        expect(program).toBe("sh");
        // The pid and the name it was read with are positional arguments, never the script.
        expect(args.slice(0, 2)).toEqual(["-c", expect.stringContaining("/proc/$1/comm")]);
      }),
  );

  test("only an orphan is offered: a heavy run ends by itself, and a running one is its owner's", () => {
    const { run } = recording();
    const orphan = POWER.leftovers[0]!;
    const power = {
      ...POWER,
      leftovers: [
        orphan,
        { ...orphan, pid: 1, kind: "heavy" as const },
        { ...orphan, pid: 2, kind: "running" as const },
      ],
    };
    expect(leftoverOffers(power, task, run).map((offer) => offer.key)).toEqual([
      `power:${orphan.pid}`,
    ]);
  });

  it.live("a guard that refuses (exit 3) reads as already gone, not as a failure", () =>
    Effect.gen(function* () {
      const { run } = recording({ code: 3, stderr: "" });
      expect(yield* endLeftover(run, { pid: 7, name: "bun" })).toBe("bun 7 is already gone");
    }),
  );
});
