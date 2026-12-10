import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { ACTIONS_LIST, commandName } from "foreman/view-names";
import { RowAction } from "foreman/ui-contract";
import { choicesOf as herdrChoicesOf } from "../../../foreman/herdr/factory/actions.js";
import { choicesOf, elapsedText } from "./card.ts";

const encode = Schema.encodeSync(RowAction);
const NOTES = "the findings";

/** What herdr's untyped `choicesOf` returns for each button. */
interface HerdrChoice {
  readonly label: string;
  readonly confirm?: boolean;
  readonly needsNotes?: boolean;
  readonly action: typeof RowAction.Encoded;
}
const herdrOf: (names: readonly string[]) => readonly HerdrChoice[] = herdrChoicesOf;

describe("the card's row actions", () => {
  test("every action sends the JSON the herdr floor sends, with the same label and confirmation", () => {
    const names = ACTIONS_LIST.map(commandName);
    for (const name of names) {
      const herdr = herdrOf([name]);
      const ours = choicesOf([name]);
      expect(ours.map((choice) => choice.label)).toEqual(herdr.map((choice) => choice.label));
      expect(ours.map((choice) => choice.confirm)).toEqual(
        herdr.map((choice) => choice.confirm === true),
      );
      herdr.forEach((choice, index) => {
        const mine = ours[index];
        expect(mine?.needsNotes).toBe(choice.needsNotes === true);
        // The floor adds the operator's notes before it sends a `reject`.
        const expected = choice.needsNotes
          ? { _tag: "reject" as const, notes: NOTES }
          : choice.action;
        const action = Option.fromNullishOr(mine).pipe(Option.flatMap((one) => one.action(NOTES)));
        expect(Option.map(action, encode)).toEqual(Option.some(expected));
      });
    }
  });

  test("a reject with no notes is not an action", () => {
    expect(choicesOf(["reject"]).map((choice) => Option.isNone(choice.action("")))).toEqual([true]);
  });

  test("a name foreman does not know gives no action", () => {
    expect(choicesOf(["no-such-action"]).map((choice) => Option.isNone(choice.action("")))).toEqual(
      [true],
    );
  });
});

describe("time in step", () => {
  const started = "2026-12-09T10:00:00.000Z";
  const at = (seconds: number) => Date.parse(started) + seconds * 1000;
  test("reads seconds, minutes, hours and days", () => {
    expect(elapsedText(started, at(45))).toBe("45s");
    expect(elapsedText(started, at(12 * 60 + 5))).toBe("12m");
    expect(elapsedText(started, at(3 * 3600 + 5 * 60))).toBe("3h 5m");
    expect(elapsedText(started, at(2 * 86400 + 4 * 3600))).toBe("2d 4h");
  });
  test("a task with no open run, or a clock behind it, reads plainly", () => {
    expect(elapsedText(null, at(10))).toBe("not started");
    expect(elapsedText(started, at(-5))).toBe("0s");
  });
});
