import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import type { Run } from "tasks";
import {
  accepts,
  callerRunOf,
  openRunOf,
  refusalOf,
  RUN_ENV,
  standingOf,
  type Write,
} from "./run-fence.ts";

const run = (id: number, role: Run["role"], ending?: string) =>
  ({
    id,
    role,
    open: ending === undefined,
    ending: ending === undefined ? Option.none() : Option.some(ending),
  }) as Run;

const WRITES: ReadonlyArray<Write> = ["exit", "wall", "turn", "usage", "log"];

/** The writes run `id` of `runs` makes. */
const made = (runs: ReadonlyArray<Run>, id: number) =>
  WRITES.filter((write) => accepts(standingOf(runs, id), write));

describe("the writes a run makes", () => {
  test("an open run makes every write", () => {
    expect(made([run(1, "author")], 1)).toEqual([...WRITES]);
  });

  // A harness reports its totals after the agent's last turn, which may be
  // after settle closed the run. Foreman has ended the terminal by then, so
  // nothing else is the agent's to write.
  test("a run closed on an ending its agent named, and not replaced, writes only its usage", () => {
    expect(made([run(1, "author", "done"), run(2, "review")], 1)).toEqual(["usage"]);
    expect(made([run(1, "review", "returned")], 1)).toEqual(["usage"]);
    expect(made([run(1, "author", "blocked-decision")], 1)).toEqual(["usage"]);
  });

  test("a run foreman took from its agent writes nothing, with or without a successor", () => {
    for (const ending of ["released", "vanished", "stopped", "walled", "canceled"]) {
      expect(made([run(1, "author", ending)], 1)).toEqual([]);
      expect(made([run(1, "author", ending), run(2, "author")], 1)).toEqual([]);
    }
  });

  test("a run a newer run of its role replaced writes nothing, however it ended", () => {
    expect(
      made([run(1, "author", "done"), run(2, "review", "returned"), run(3, "author")], 1),
    ).toEqual([]);
    expect(made([run(1, "author", "done"), run(2, "author", "done")], 1)).toEqual([]);
  });

  // A correction round is an author run of its own, open beside the review
  // that sent it: it replaces the lap's first run, and each open run writes.
  test("a correction round takes the lap run it follows, and writes beside the open review", () => {
    const runs = [run(1, "author", "done"), run(2, "review"), run(3, "author")];
    expect(made(runs, 1)).toEqual([]);
    expect(made(runs, 2)).toEqual([...WRITES]);
    expect(made(runs, 3)).toEqual([...WRITES]);
  });

  // Foreman closes a run before it opens its replacement, so a newer row of
  // the role beside an open run is one foreman did not open: a hand-recorded
  // run. It does not take the open run; it does replace a finished one.
  test("a newer row of its role never takes an open run", () => {
    const hand = { ...run(2, "author"), open: false };
    expect(made([run(1, "author"), hand], 1)).toEqual([...WRITES]);
    expect(made([run(1, "author", "done"), hand], 1)).toEqual([]);
  });

  test("a run of another role after it, however it ended, does not take a finished run", () => {
    for (const ending of ["returned", "approved", "vanished", "released"]) {
      expect(made([run(1, "author", "done"), run(2, "review", ending)], 1)).toEqual(["usage"]);
    }
    expect(made([run(1, "author", "done"), run(2, "check", "passed")], 1)).toEqual(["usage"]);
    expect(made([run(1, "review", "returned"), run(2, "author")], 1)).toEqual(["usage"]);
  });

  test("a run closed with no ending, or no run at all, writes nothing", () => {
    const unsettled = { ...run(1, "author"), open: false };
    expect(made([unsettled], 1)).toEqual([]);
    expect(made([run(1, "author")], 9)).toEqual([]);
  });
});

describe("refusalOf", () => {
  test("is undefined for a write the run makes", () => {
    expect(refusalOf([run(1, "author", "done")], 1, "usage")).toBeUndefined();
  });

  test("names the write, the run and why, and no text of the write", () => {
    expect(refusalOf([run(1, "author", "vanished"), run(2, "author")], 1, "log")).toBe(
      "foreman: ignored the log note from run 1: author run 2 replaced it",
    );
    expect(refusalOf([run(1, "author", "released")], 1, "usage")).toBe(
      "foreman: ignored the token usage report from run 1: it ended released",
    );
    for (const [write, name] of [
      ["exit", "exit"],
      ["log", "log note"],
    ] as const) {
      expect(refusalOf([run(1, "author", "done"), run(2, "review")], 1, write)).toBe(
        `foreman: ignored the ${name} from run 1: it is closed`,
      );
    }
    expect(refusalOf([run(1, "author")], 9, "wall")).toBe(
      "foreman: ignored the usage wall from run 9: the task has no such run",
    );
    expect(refusalOf([run(1, "author")], 9, "turn")).toBe(
      "foreman: ignored the turn report from run 9: the task has no such run",
    );
  });
});

describe("callerRunOf", () => {
  test("reads the run id an agent was launched with", () => {
    expect(callerRunOf({ [RUN_ENV]: "42" })).toEqual({ _tag: "Named", run: 42 });
  });

  test("a caller that sets no run names none", () => {
    expect(callerRunOf({})).toEqual({ _tag: "None" });
  });

  // A bad credential is never an unrestricted caller.
  test("a value that is not a run id is malformed", () => {
    for (const value of ["", "0", "4x", "1x", "-3", "1.5", " 2"]) {
      expect(callerRunOf({ [RUN_ENV]: value })).toEqual({ _tag: "Malformed", value });
    }
  });
});

describe("openRunOf", () => {
  test("the open run of a role is its newest open run", () => {
    const runs = [run(1, "author", "released"), run(2, "review", "returned"), run(3, "author")];
    expect(openRunOf(runs, "author")).toBe(3);
    expect(openRunOf(runs, "review")).toBeUndefined();
  });
});
