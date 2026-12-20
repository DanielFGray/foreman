import { describe, expect, layer, test } from "@effect/vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import type { CommandNode } from "./pipeline.ts";
import { place, QUEUE } from "./pipeline.ts";
import { Paths } from "./paths.ts";
import { attemptsOf, type Item, Records } from "./records.ts";
import { sendBackOf } from "./lap.ts";
import { factsOf } from "./pipeline-facts.ts";
import { newRunFor } from "./run-record.ts";
import { notesLines } from "./run-summary.ts";
import { applyRow, ranAt, type RunEvent, stepOf, type StepRules, unblockedOf } from "./run-step.ts";
import type { Ladder } from "./ladder.ts";
import { Tracker } from "./tracker.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import type { EventKind } from "./fleet-events.ts";
import { ScratchStore, spendsUnder } from "./scratch-store.ts";

// ProjectTracker reads the policy file; a path with no file is the default, every project on tasks.
process.env["FOREMAN_POLICY"] = join(tmpdir(), "foreman-test-no-policy", "policy.json");

const rules: StepRules = {
  ladder: [
    {
      name: "cheap",
      harness: "test",
      level: 0,
      model: undefined,
      spends: spendsUnder("test"),
      enabled: true,
      author: true,
      unmetered: false,
    },
    {
      name: "dear",
      harness: "test",
      level: 1,
      model: undefined,
      spends: spendsUnder("test"),
      enabled: true,
      author: true,
      unmetered: false,
    },
  ],
  reviewers: [
    {
      name: "dear",
      harness: "test",
      model: "m-dear",
      spends: spendsUnder("test", "m-dear"),
      thinking: "high",
      unmetered: false,
    },
  ],
  attemptsPerLevel: 2,
  pipeline: EXAMPLE_PIPELINES.worktree,
};

const lint: CommandNode = {
  kind: "command",
  id: "lint",
  of: "check",
  set: { command: "bun run lint" },
  exits: [
    { id: "passed", name: "passed", to: "review-gate" },
    { id: "failed", name: "failed", to: QUEUE, fails: "author" },
  ],
};

const started = (id: string, role: "author" | "review", rung: string, commit?: string) =>
  newRunFor({
    task: { id, title: id, project: "foreman", labels: [] },
    branch: `foreman/${id}`,
    harness: "test",
    model: undefined,
    rung,
    spends: spendsUnder("test"),
    role,
    node: role,
    commit,
  });

const checked = (id: string, ending: "passed" | "failed", commit: string): RunEvent => ({
  _tag: "Checked",
  block: lint,
  check: {
    project: "foreman",
    task: id,
    node: lint.id,
    command: String(lint.set["command"]),
    commit,
    ending,
  },
});

const sentBack = (id: string, commit: string, notes: string): RunEvent => ({
  _tag: "SentBack",
  verdict: {
    project: "foreman",
    task: id,
    slice: id,
    node: "review",
    ending: "returned",
    commit,
    notes,
  },
});

const authorOn = (rung: string) => (id: string) =>
  ({ _tag: "AuthorStarted", run: started(id, "author", rung) }) as const;
const reviewOn = (rung: string, commit: string) => (id: string) =>
  ({ _tag: "ReviewStarted", run: started(id, "review", rung, commit) }) as const;
const fixed = (event: RunEvent) => (): RunEvent => event;

/** Each scenario's events, built from the task id the store gives it. */
const scenarios: Record<string, ReadonlyArray<(id: string) => RunEvent>> = {
  "approved and landed": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "ExitNamed", exit: "approved", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "review", tip: "c1" }),
    fixed({ _tag: "Landed" }),
  ],
  "landed on a route that goes on, then completed at a done": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "ExitNamed", exit: "approved", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "review", tip: "c1" }),
    (id) => ({
      _tag: "Landed",
      onward: {
        project: "foreman",
        task: id,
        node: "land",
        ending: "landed",
        commit: "m1",
        base: "t0",
      },
    }),
    fixed({ _tag: "Landed" }),
  ],
  "returned with findings that fail the author": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "ExitNamed", exit: "returned", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "ReviewReturned" }),
    authorOn("dear"),
  ],
  "an operator sends an approved task back to its author": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "ExitNamed", exit: "approved", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "review", tip: "c1" }),
    (id) => sentBack(id, "c1", "the migration drops a column"),
    authorOn("dear"),
  ],
  "stops spend the rung's attempts, then climb": [
    authorOn("cheap"),
    fixed({ _tag: "Stopped", ending: "stopped" }),
    authorOn("cheap"),
    fixed({ _tag: "Stalled", role: "author", who: "test" }),
    authorOn("cheap"),
    fixed({ _tag: "Stopped", ending: "vanished" }),
    (id) => ({ _tag: "AuthorReplaced", run: started(id, "author", "dear") }),
  ],
  "a stalled reviewer with no reviewer left parks": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "Stalled", role: "review", who: "reviewer dear" }),
  ],
  "walls on both roles": [
    authorOn("cheap"),
    fixed({ _tag: "Walled", role: "author" }),
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "Walled", role: "review" }),
  ],
  "checks pass, then fail back to the queue": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    (id) => checked(id, "passed", "c1"),
    (id) => checked(id, "failed", "c1"),
  ],
  "a requeued task closes its open run, and its exit stands": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "already-done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "Requeued" }),
  ],
  "a landing that conflicts, breaks, and is climbed by hand": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    fixed({ _tag: "Conflicted" }),
    authorOn("cheap"),
    fixed({ _tag: "Broke" }),
    fixed({ _tag: "Climbed" }),
  ],
  "a blocked author parks with its reason and notes": [
    authorOn("cheap"),
    fixed({
      _tag: "ExitNamed",
      exit: "blocked-stale-brief",
      commit: "c1",
      notes: Option.some("the brief names a block the drawing lacks"),
    }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
  ],
  "a blocked reviewer parks the task to wait on its blocker": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    fixed({ _tag: "ExitNamed", exit: "blocked-prerequisite", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "review", tip: "c1" }),
  ],
  "a round takes its reviewer's slot in one write": [
    authorOn("cheap"),
    fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
    fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
    reviewOn("dear", "c1"),
    (id) => ({
      _tag: "RoundStarted",
      run: { ...started(id, "author", "cheap"), work: "correction" },
      takesReviewSlot: true,
    }),
  ],
};

/** The kinds of the events each scenario writes to the fleet's feed, in order. */
const feeds: Record<keyof typeof scenarios, ReadonlyArray<EventKind>> = {
  "approved and landed": ["dispatched", "decided", "dispatched", "decided", "landed"],
  "landed on a route that goes on, then completed at a done": [
    "dispatched",
    "decided",
    "dispatched",
    "decided",
    "landed",
    "landed",
  ],
  "returned with findings that fail the author": [
    "dispatched",
    "decided",
    "dispatched",
    "decided",
    "returned",
    "dispatched",
  ],
  "an operator sends an approved task back to its author": [
    "dispatched",
    "decided",
    "dispatched",
    "decided",
    "decided",
    "returned",
    "dispatched",
  ],
  "stops spend the rung's attempts, then climb": [
    "dispatched",
    "returned",
    "dispatched",
    "returned",
    "dispatched",
    "returned",
    "dispatched",
  ],
  "a stalled reviewer with no reviewer left parks": [
    "dispatched",
    "decided",
    "dispatched",
    "parked",
  ],
  "walls on both roles": ["dispatched", "wall", "dispatched", "decided", "dispatched", "wall"],
  "checks pass, then fail back to the queue": [
    "dispatched",
    "decided",
    "decided",
    "decided",
    "returned",
  ],
  "a round takes its reviewer's slot in one write": [
    "dispatched",
    "decided",
    "dispatched",
    "dispatched",
  ],
  "a blocked author parks with its reason and notes": ["dispatched", "decided", "parked"],
  "a blocked reviewer parks the task to wait on its blocker": [
    "dispatched",
    "decided",
    "dispatched",
    "decided",
    "parked",
  ],
  "a requeued task closes its open run, and its exit stands": ["dispatched", "decided", "returned"],
  "a landing that conflicts, breaks, and is climbed by hand": [
    "dispatched",
    "decided",
    "returned",
    "dispatched",
    "returned",
  ],
};

/**
 * The task as the step reads it, with each run id mapped to its place in the
 * task: the store numbers runs across every task, the fold within one. A run's
 * start is the store's clock, which the fold has no part in, so it is left out.
 */
const view = (task: Item) => {
  const place = new Map(task.runs.map((run, index) => [run.id, index + 1]));
  return {
    status: task.status,
    parked: task.parked,
    charges: task.charges.map((charge) => ({
      ...charge,
      run: Option.flatMap(charge.run, (run) => Option.fromNullishOr(place.get(run))),
    })),
    runs: task.runs.map(({ id, startedAt: _clock, ...run }) => ({ ...run, id: place.get(id) })),
  };
};

const run = <A, E>(
  f: (records: Records["Service"], tracker: Tracker["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    return yield* f(yield* Records, yield* Tracker);
  });

const recordsLayer = Records.layer.pipe(
  Layer.provide(
    Layer.mergeAll(ScratchStore.connected, Paths.layer.pipe(Layer.provideMerge(BunServices.layer))),
  ),
);

layer(recordsLayer, { excludeTestServices: true })("applyRow agrees with the store", (it) => {
  /** Each part of a row some scenario wrote, so a part no scenario reaches fails the last test. */
  const written = new Set<string>();

  for (const [name, events] of Object.entries(scenarios)) {
    it.effect(name, () =>
      Effect.gen(function* () {
        const id = yield* run((_, tracker) =>
          tracker.add({ project: "foreman", title: name, description: "", labels: [] }),
        );
        let folded = yield* run((records) => records.show(id));
        for (const eventOf of events) {
          const event = eventOf(id);
          const stored = yield* run((records) => records.show(id));
          const { row } = stepOf(stored, event, rules);
          yield* run((records) => records.write({ id, project: "foreman" }, row));
          if (row.move !== undefined) written.add(row.move);
          for (const [part, value] of Object.entries(row)) {
            if (
              part !== "move" &&
              value !== undefined &&
              !(Array.isArray(value) && value.length === 0)
            ) {
              written.add(part);
            }
          }
          folded = applyRow(folded, row);

          expect({ event: event._tag, ...view(folded) }).toEqual({
            event: event._tag,
            ...view(yield* run((records) => records.show(id))),
          });
        }
        const logged = yield* run((records) => records.newestEvents(1000));
        const mine = logged.filter((event) => event.task === id);
        expect(mine.map((event) => event.kind)).toEqual([...feeds[name]!]);
        expect(mine.every((event) => event.project === "foreman")).toBe(true);
        // The event carries the task and the kind; its line repeats neither.
        expect(
          mine.filter((event) => event.text.includes(id) || event.text.startsWith(event.kind)),
        ).toEqual([]);
      }),
    );
  }

  for (const takesReviewSlot of [true, false]) {
    it.effect(
      `a round that ${takesReviewSlot ? "takes" : "leaves"} its reviewer's slot stores the review ${takesReviewSlot ? "released, with no charge" : "open"}`,
      () =>
        Effect.gen(function* () {
          const id = yield* run((_, tracker) =>
            tracker.add({ project: "foreman", title: "round", description: "", labels: [] }),
          );
          const events: ReadonlyArray<(id: string) => RunEvent> = [
            ...scenarios["a round takes its reviewer's slot in one write"]!.slice(0, -1),
            (task) => ({
              _tag: "RoundStarted",
              run: { ...started(task, "author", "cheap"), work: "correction" },
              takesReviewSlot,
            }),
          ];
          for (const eventOf of events) {
            const stored = yield* run((records) => records.show(id));
            yield* run((records) =>
              records.write({ id, project: "foreman" }, stepOf(stored, eventOf(id), rules).row),
            );
          }
          const stored = yield* run((records) => records.show(id));
          expect(stored.runs.filter((entry) => entry.role === "review")).toMatchObject([
            takesReviewSlot ? { open: false, ending: Option.some("released") } : { open: true },
          ]);
          expect(stored.runs.at(-1)).toMatchObject({ work: "correction", open: true });
          expect(stored.charges).toEqual([]);
        }),
    );
  }

  it.effect(
    "a blocked run keeps its ending, releases the task, charges nothing and counts no attempt",
    () =>
      Effect.gen(function* () {
        const ended = [];
        for (const name of [
          "a blocked author parks with its reason and notes",
          "a blocked reviewer parks the task to wait on its blocker",
        ]) {
          const id = yield* run((_, tracker) =>
            tracker.add({ project: "foreman", title: name, description: "", labels: [] }),
          );
          for (const eventOf of scenarios[name]!) {
            const stored = yield* run((records) => records.show(id));
            yield* run((records) =>
              records.write({ id, project: "foreman" }, stepOf(stored, eventOf(id), rules).row),
            );
          }
          const stored = yield* run((records) => records.show(id));
          ended.push({
            status: stored.status,
            parked: stored.parked,
            charges: stored.charges,
            attempts: attemptsOf(stored, ["cheap", "dear"]),
            last: Option.getOrUndefined(stored.runs.at(-1)!.ending),
            open: stored.runs.some((entry) => entry.open),
          });
        }
        expect(ended).toEqual([
          {
            status: "open",
            parked: "blocked (stale-brief) at author: the brief names a block the drawing lacks",
            charges: [],
            attempts: 0,
            last: "blocked-stale-brief",
            open: false,
          },
          {
            status: "open",
            parked: "blocked (prerequisite) at review",
            charges: [],
            attempts: 0,
            last: "blocked-prerequisite",
            open: false,
          },
        ]);
      }),
  );

  it.effect(
    "a blocked-decision park clears once the store lists the task ready again, and only as written",
    () =>
      Effect.gen(function* () {
        const add = (title: string) =>
          run((_, tracker) =>
            tracker.add({ project: "foreman", title, description: "", labels: [] }),
          );
        const id = yield* add("blocked on a question");
        const question = yield* add("which store wins?");
        yield* run((_, tracker) => tracker.blocks(question, id));
        for (const eventOf of [
          authorOn("cheap"),
          fixed({
            _tag: "ExitNamed",
            exit: "blocked-decision",
            commit: undefined,
            notes: Option.some("filed the question.\n\nIt asks which store wins."),
          }),
          fixed({ _tag: "HandedOff", role: "author", tip: undefined }),
        ]) {
          const stored = yield* run((records) => records.show(id));
          yield* run((records) =>
            records.write({ id, project: "foreman" }, stepOf(stored, eventOf(id), rules).row),
          );
        }
        const readyIds = run((records) => records.ready(Option.none())).pipe(
          Effect.map((tasks) => tasks.map((task) => task.id)),
        );
        const parked = yield* run((records) => records.show(id));
        expect(parked.parked).toBe(
          "blocked (decision) at author: filed the question.\n\nIt asks which store wins.",
        );
        expect(yield* readyIds).not.toContain(id);

        yield* run((_, tracker) => tracker.claim(question));
        yield* run((_, tracker) => tracker.complete(question));
        expect(yield* readyIds).toContain(id);
        // A park the operator or a later step rewrote is not this run's to clear.
        expect(unblockedOf({ ...parked, parked: "the operator's own park" })).toBeUndefined();

        const park = unblockedOf(parked)!;
        yield* run((records) =>
          records.write(
            { id, project: "foreman" },
            stepOf(parked, { _tag: "Unblocked", park }, rules).row,
          ),
        );
        expect((yield* run((records) => records.show(id))).parked).toBeUndefined();
      }),
  );

  it.effect("a submitted patch waits at landing or review and parks when returned", () =>
    Effect.gen(function* () {
      const pipeline = EXAMPLE_PIPELINES.worktree;
      for (const mode of ["land", "review"] as const) {
        const id = yield* run((_, tracker) =>
          tracker.add({
            project: "foreman",
            title: mode,
            description: "",
            labels: [],
            status: "proposed",
          }),
        );
        const task = yield* run((records) => records.show(id));
        const row = stepOf(
          task,
          {
            _tag: "Submitted",
            run: {
              project: task.project,
              task: id,
              slice: task.title,
              mode,
              node: "author",
              ending: "done",
              commit: "c1",
              range: { forkPoint: "c0", commits: [{ commit: "c1" }] },
            },
          },
          rules,
        ).row;
        yield* run((records) => records.write(task, row));
        const stored = yield* run((records) => records.show(id));
        expect(view(stored)).toEqual(view(applyRow(task, row)));
        expect(place(pipeline, factsOf({ ...stored, tip: "c1" }, pipeline))).toMatchObject({
          _tag: "At",
          node: { id: mode },
          gates: [{ step: mode }],
        });
        // A moved tip voids the handoff to a land, and no fleet author can
        // take the patch up; a reviewer reads whatever tip it is sent.
        expect(place(pipeline, factsOf({ ...stored, tip: "c2" }, pipeline))).toMatchObject(
          mode === "land"
            ? { _tag: "Parked", node: "author" }
            : { _tag: "At", node: { id: "review" } },
        );

        const event =
          mode === "land" ? ({ _tag: "Broke" } as const) : sentBack(id, "c1", "fix the change");
        const returned = stepOf(stored, event, rules).row;
        yield* run((records) => records.write(stored, returned));
        const parked = yield* run((records) => records.show(id));
        expect(parked).toMatchObject({ status: "open", parked: expect.any(String), charges: [] });
        if (mode === "land") {
          yield* run((records) => records.write(parked, { ...row, clearPark: parked.parked }));
          expect(yield* run((records) => records.show(id))).toMatchObject({
            status: "in_progress",
            parked: undefined,
          });
          const hold = "protected change on c1";
          const held = stepOf(parked, { _tag: "ProtectedHeld", reason: hold }, rules).row;
          yield* run((records) => records.write(parked, held));
          const decision = stepOf(
            parked,
            {
              _tag: "ProtectedDecided",
              decision: "return",
              expectedPark: hold,
              verdict: {
                project: parked.project,
                task: id,
                slice: parked.title,
                node: "protected",
                ending: "released",
                commit: "c1",
                notes: "returned",
              },
            },
            rules,
          ).row;
          yield* run((records) => records.write(parked, decision));
          expect(yield* run((records) => records.show(id))).toMatchObject({
            status: "open",
            parked: expect.stringContaining("returned the submitted patch"),
            charges: [],
          });
        }
      }
    }),
  );

  it.effect(
    "a task rejected at a gate goes back to its author, with the note as the findings",
    () =>
      Effect.gen(function* () {
        const id = yield* run((_, tracker) =>
          tracker.add({ project: "foreman", title: "gated", description: "", labels: [] }),
        );
        const events: ReadonlyArray<RunEvent> = [
          authorOn("cheap")(id),
          { _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() },
          { _tag: "HandedOff", role: "author", tip: "c1" },
          reviewOn("dear", "c1")(id),
          {
            _tag: "ExitNamed",
            exit: "approved",
            commit: "c1",
            notes: Option.none(),
            role: "review",
          },
          { _tag: "HandedOff", role: "review", tip: "c1" },
        ];
        for (const event of events) {
          const stored = yield* run((records) => records.show(id));
          yield* run((records) =>
            records.write({ id, project: "foreman" }, stepOf(stored, event, rules).row),
          );
        }
        const gated = yield* run((records) => records.show(id));
        expect(sendBackOf(gated, rules.pipeline!)).toMatchObject({ node: "review" });
        expect(
          place(rules.pipeline!, factsOf({ ...gated, tip: "c1" }, rules.pipeline!)),
        ).toMatchObject({
          _tag: "At",
          node: { id: "land" },
        });

        const sent = stepOf(gated, sentBack(id, "c1", "the migration drops a column"), rules);
        expect(sent.row.charges).toEqual(["cheap"]);
        yield* run((records) => records.write({ id, project: "foreman" }, sent.row));

        const sentTask = yield* run((records) => records.show(id));
        // The author's next step is where a reviewer's return leads: through the climb gate.
        expect(
          place(rules.pipeline!, factsOf({ ...sentTask, tip: "c1" }, rules.pipeline!)),
        ).toMatchObject({
          _tag: "At",
          node: { id: "author" },
        });
        expect(sendBackOf(sentTask, rules.pipeline!)).toBeUndefined();
        const history = yield* run((records) => records.history([id]));
        expect(notesLines(history)).toEqual([
          expect.stringMatching(/^run \d+ review returned:$/),
          "  the migration drops a column",
        ]);
      }),
  );

  test("the scenarios write every part of a row", () => {
    expect([...written].sort()).toEqual([
      "charges",
      "check",
      "claim",
      "close",
      "complete",
      "exit",
      "feed",
      "land",
      "landing",
      "open",
      "park",
      "reopen",
      "verdict",
    ]);
  });
});

describe("stepOf writes an exit's notes with the exit", () => {
  test("the exit row carries the notes the event names, absent or not", () => {
    const task = { id: "t", labels: [], runs: [], charges: [] };
    const noted = stepOf(
      task,
      { _tag: "ExitNamed", exit: "returned", commit: "c1", notes: Option.some("no test") },
      rules,
    );
    const bare = stepOf(
      task,
      { _tag: "ExitNamed", exit: "returned", commit: "c1", notes: Option.none() },
      rules,
    );
    expect(noted.row.exit).toEqual({
      run: undefined,
      ending: "returned",
      commit: "c1",
      notes: Option.some("no test"),
    });
    expect(bare.row.exit?.notes).toEqual(Option.none());
  });
});

describe("ranAt names the rung a task with no author run would start on", () => {
  const low = { ...rules.ladder[0]!, name: "low", level: 0 };
  const high = { ...rules.ladder[0]!, name: "high", level: 1 };
  const ladder: Ladder = [low, high];

  test("a larger task that every rung above the start has failed names the start rung", () => {
    // The failure on `high` leaves no rung for the task, so the answer is the rung it
    // would have started on, which is `high` for a size-3 task and not the bottom.
    const task = {
      labels: ["size:3"],
      runs: [],
      charges: [{ rung: "high", run: Option.none(), forgiven: false }],
    };
    expect(ranAt(task, ladder)).toBe("high");
  });
});
