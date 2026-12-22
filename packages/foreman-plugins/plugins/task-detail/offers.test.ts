import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import type { FactoryToken, FactoryView } from "foreman/factory-view";
import { ACTIONS_LIST, INTERVENTIONS, commandName } from "foreman/view-names";
import { BoardError } from "foreman/task-board";
import { RowAction } from "foreman/ui-contract";
import { choicesOf as herdrChoicesOf } from "foreman-herdr/actions";
import { said } from "../../src/offers.ts";
import { choicesOf, offersOf, supportOf } from "./offers.ts";

const encode = Schema.encodeSync(RowAction);
const NOTES = "the findings";

/** What herdr's untyped `choicesOf` returns for each button. */
interface HerdrChoice {
  readonly label: string;
  readonly confirm?: boolean;
  readonly needsNotes?: boolean;
  readonly action: typeof RowAction.Encoded;
}
const herdrOf: (names: readonly string[], hold?: string) => readonly HerdrChoice[] = herdrChoicesOf;

describe("the task offers' row actions", () => {
  test("every action sends the JSON the herdr floor sends, with the same label and confirmation", () => {
    const names = ACTIONS_LIST.map(commandName);
    for (const name of names) {
      const herdr = herdrOf([name], "shown-hold");
      const ours = choicesOf([name], "shown-hold");
      expect(ours.map((choice) => choice.label)).toEqual(herdr.map((choice) => choice.label));
      expect(ours.map((choice) => choice.confirm)).toEqual(
        herdr.map((choice) => choice.confirm === true),
      );
      herdr.forEach((choice, index) => {
        const mine = ours[index];
        expect(mine?.needsNotes).toBe(choice.needsNotes === true);
        const expected = choice.action;
        const action = Option.fromNullishOr(mine).pipe(Option.flatMap((one) => one.action(NOTES)));
        expect(Option.map(action, encode)).toEqual(Option.some(expected));
      });
    }
  });

  test("a name foreman does not know gives no action", () => {
    expect(choicesOf(["no-such-action"]).map((choice) => Option.isNone(choice.action("")))).toEqual(
      [true],
    );
  });
});

const token = (actions: ReadonlyArray<string>): FactoryToken => ({
  key: "ts-1",
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "authoring",
  state: "running",
  node: "author",
  via: null,
  waitsFor: [],
  actions,
  url: null,
  terminal: "t1",
  startedAt: new Date(Date.now() - 125_000).toISOString(),
  changes: null,
});

const reading = (tokens: ReadonlyArray<FactoryToken>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  mode: "running",
  slots: 1,
  slotStalls: [],
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [
    {
      project: "demo",
      column: 0,
      row: 0,
      directory: "/work/demo",
      stopped: [],
      unreachable: null,
      tokens: [...tokens],
      stalls: {
        queue: IDLE_STALL,
        author: IDLE_STALL,
        review: IDLE_STALL,
        proof: IDLE_STALL,
        landing: IDLE_STALL,
      },
    },
  ],
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

describe("the task offers", () => {
  it.live("a protected action answers only the hold from the attention row", () =>
    Effect.gen(function* () {
      const sent: Array<[string, RowAction]> = [];
      const view: FactoryView = {
        ...reading([token(["approve", "return"])]),
        alerts: [
          {
            scope: "task",
            key: "ts-1",
            project: "demo",
            text: "protected changes",
            detail: "the patch",
            actions: ["approve", "return"],
            protectedHold: "shown-hold",
          },
        ],
      };
      const offers = offersOf(view, "ts-1", {
        run: (id, action) => Effect.sync(() => void sent.push([id, action])),
      });
      expect(offers.map(({ label }) => label)).toEqual(["approve", "return"]);
      yield* offers[0]!.run("");
      expect(sent).toEqual([["ts-1", { _tag: "approve", hold: "shown-hold" }]]);
    }),
  );

  it.live("each row action is a command-card offer on its task, sent as TaskAction", () =>
    Effect.gen(function* () {
      const sent: Array<[string, RowAction]> = [];
      const offers = offersOf(reading([token(["kill", "intervene"])]), "ts-1", {
        run: (id, action) => Effect.sync(() => void sent.push([id, action])),
      });
      expect(offers.map((offer) => [offer.label, offer.confirm, offer.needsNotes])).toEqual([
        ["kill", true, false],
        ...INTERVENTIONS.map((how) => [`intervene: ${how}`, false, false]),
      ]);
      expect(yield* offers[0]!.run("")).toEqual(said("kill ts-1"));
      expect(sent[0]).toEqual(["ts-1", { _tag: "kill", reason: Option.none() }]);
      expect(yield* offers[1]!.run("")).toEqual(said("intervene: continue ts-1"));
    }),
  );

  test("another task's actions are not offered", () => {
    const run = () => Effect.void;
    expect(offersOf(reading([token(["kill"])]), "ts-2", { run })).toEqual([]);
  });

  it.effect("a tracker is asked once per project, and again after it could not be read", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const supports = yield* supportOf({
        supports: (project) =>
          Effect.suspend(() => {
            asked.push(project);
            return asked.length === 1
              ? Effect.fail(new BoardError({ detail: "unreachable" }))
              : Effect.succeed({ fields: [], moves: ["start" as const] });
          }),
      });
      expect((yield* supports("demo")).moves).toEqual([]);
      expect((yield* supports("demo")).moves).toEqual(["start"]);
      expect((yield* supports("demo")).moves).toEqual(["start"]);
      expect(asked).toEqual(["demo", "demo"]);
    }),
  );
});

const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;
