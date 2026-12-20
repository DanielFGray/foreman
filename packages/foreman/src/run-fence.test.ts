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

const WRITES: ReadonlyArray<Write> = ["exit", "wall", "usage", "log"];

/** The writes run `id` of `runs` makes. */
const made = (runs: ReadonlyArray<Run>, id: number) =>
  WRITES.filter((write) => accepts(standingOf(runs, id), write));

describe("the writes a run makes", () => {
  test("an open run makes every write", () => {
    expect(made([run(1, "author")], 1)).toEqual([...WRITES]);
  });

  // The correction round: the author's run closed `done` at handoff while its
  // pane stays live, and the review run is open.
  test("a run closed on an exit and not replaced writes its log and usage, never an exit or a wall", () => {
    expect(made([run(1, "author", "done"), run(2, "review")], 1)).toEqual(["usage", "log"]);
    expect(made([run(1, "review", "returned")], 1)).toEqual(["usage", "log"]);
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

  // Foreman closes a run before it opens its replacement, so a newer row of
  // the role beside an open run is one foreman did not open: a hand-recorded
  // run. It does not take the open run; it does replace a finished one.
  test("a newer row of its role never takes an open run", () => {
    const hand = { ...run(2, "author"), open: false };
    expect(made([run(1, "author"), hand], 1)).toEqual([...WRITES]);
    expect(made([run(1, "author", "done"), hand], 1)).toEqual([]);
  });

  // A review that closed ended its author's correction rounds: a pane that a
  // stop could not reach writes nothing in the gap before the next author run.
  test("a run whose following agent run closed on an exit writes nothing", () => {
    for (const ending of ["returned", "approved"]) {
      expect(made([run(1, "author", "done"), run(2, "review", ending)], 1)).toEqual([]);
    }
    expect(refusalOf([run(1, "author", "done"), run(2, "review", "returned")], 1, "log")).toBe(
      "foreman: ignored the log note from run 1: review run 2 after it ended returned",
    );
  });

  // A reviewer foreman replaced decided nothing: the next reviewer can still
  // send the author a correction round, before and after it starts.
  test("a following run that foreman replaced does not take a finished run", () => {
    for (const ending of ["vanished", "walled", "stopped", "released"]) {
      const replaced = [run(1, "author", "done"), run(2, "review", ending)];
      expect(made(replaced, 1)).toEqual(["usage", "log"]);
      expect(made([...replaced, run(3, "review")], 1)).toEqual(["usage", "log"]);
    }
  });

  test("a check run after it, open or closed, does not take a finished run", () => {
    const runs = [run(1, "author", "done"), run(2, "check", "passed"), run(3, "review")];
    expect(made(runs, 1)).toEqual(["usage", "log"]);
  });

  test("a returned review keeps its usage while the next author run is open", () => {
    expect(made([run(1, "review", "returned"), run(2, "author")], 1)).toEqual(["usage", "log"]);
  });

  test("a run closed with no ending, or no run at all, writes nothing", () => {
    const unsettled = { ...run(1, "author"), open: false };
    expect(made([unsettled], 1)).toEqual([]);
    expect(made([run(1, "author")], 9)).toEqual([]);
  });
});

describe("refusalOf", () => {
  test("is undefined for a write the run makes", () => {
    expect(refusalOf([run(1, "author", "done")], 1, "log")).toBeUndefined();
  });

  test("names the write, the run and why, and no text of the write", () => {
    expect(refusalOf([run(1, "author", "vanished"), run(2, "author")], 1, "log")).toBe(
      "foreman: ignored the log note from run 1: author run 2 replaced it",
    );
    expect(refusalOf([run(1, "author", "released")], 1, "usage")).toBe(
      "foreman: ignored the token usage report from run 1: it ended released",
    );
    expect(refusalOf([run(1, "author", "done"), run(2, "review")], 1, "exit")).toBe(
      "foreman: ignored the exit from run 1: it is closed",
    );
    expect(refusalOf([run(1, "author")], 9, "wall")).toBe(
      "foreman: ignored the usage wall from run 9: the task has no such run",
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
