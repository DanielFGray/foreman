import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { connectionAt, Tasks } from "tasks";
import {
  answeredFrom,
  answerFromDecision,
  candidatesFor,
  overruleAnswer,
  provenBy,
  recordDecision,
} from "./decision-answer.ts";
import { DecisionJudge, JudgeError, type Decision } from "./decision-judge.ts";
import { TrackerError } from "./errors.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { ScratchStore } from "./scratch-store.ts";
import { routeByProject, TasksTracker } from "./tracker.ts";

const setup = Effect.gen(function* () {
  const local = yield* TasksTracker;
  const tracker = routeByProject(
    { tasks: local, github: local, linear: local },
    Effect.succeed(DEFAULT_POLICY),
  );
  const ask = (project: string, title: string) =>
    tracker.add({ project, title, description: "", labels: ["question"] });
  const stateOf = (id: string) =>
    Effect.gen(function* () {
      const item = Option.getOrThrow(yield* tracker.lookup(id));
      return {
        status: item.status,
        from: answeredFrom(item),
        logs: (yield* tracker.logs(id)).map((entry) => entry.message),
      };
    });
  return { tracker, ask, stateOf };
});

type Judge = DecisionJudge["Service"];

/** A judge that names the first decision it is shown and quotes all of it. */
const agreeing = () => {
  const seen: Array<ReadonlyArray<Decision>> = [];
  const judge: Judge = {
    judge: (_question, decisions) =>
      Effect.sync(() => {
        seen.push(decisions);
        return { match: decisions[0]?.task ?? null, quote: decisions[0]?.answer ?? "" };
      }),
  };
  return { judge, seen };
};

const connected = (file: string) =>
  Tasks.layerSql.pipe(Layer.provideMerge(connectionAt(file)), Layer.merge(BunServices.layer));

layer(ScratchStore.with(connected), { excludeTestServices: true })("answer from decision", (it) => {
  it.effect("answers from the same project's decision, and an overrule is final", () =>
    Effect.gen(function* () {
      const { tracker, ask, stateOf } = yield* setup;
      const earlier = yield* ask("alpha", "Which database for release storage?");
      yield* recordDecision(tracker, earlier, "Use sqlite for release storage.");
      const elsewhere = yield* ask("beta", "Which database for release storage?");
      yield* recordDecision(tracker, elsewhere, "Use postgres for release storage.");
      const question = yield* ask("alpha", "What database holds release storage?");
      const waiter = yield* tracker.add({
        project: "alpha",
        title: "store releases",
        description: "",
        labels: [],
      });
      yield* tracker.blocks(question, waiter);
      const { judge, seen } = agreeing();
      const check = answerFromDecision(tracker, question).pipe(
        Effect.provideService(DecisionJudge, judge),
      );

      expect(Option.getOrNull(yield* check)).toBe(earlier);
      expect(seen.map((decisions) => decisions.map((one) => one.task))).toEqual([[earlier]]);
      expect(yield* stateOf(question)).toEqual({
        status: "done",
        from: earlier,
        logs: [
          `Answered from the operator's decision on ${earlier}: Use sqlite for release storage.`,
        ],
      });
      expect(yield* tracker.blocked(waiter)).toBe(false);
      const told = () =>
        Effect.map(tracker.logs(waiter), (logs) => logs.map((entry) => entry.message));
      expect(yield* told()).toEqual([
        `${question} (What database holds release storage?) was answered from the operator's decision on ${earlier}: Use sqlite for release storage.`,
      ]);

      yield* overruleAnswer(tracker, question);
      expect(yield* stateOf(question)).toMatchObject({ status: "open", from: undefined });
      expect(yield* tracker.blocked(waiter)).toBe(true);
      expect((yield* told()).at(-1)).toBe(
        `The answer to ${question} (What database holds release storage?) from the decision on ${earlier} was overruled: it waits for the operator again.`,
      );
      expect(Option.isNone(yield* check)).toBe(true);
      expect(seen).toHaveLength(1);

      yield* recordDecision(tracker, question, "Use duckdb.");
      expect((yield* told()).at(-1)).toBe(
        `The operator answered ${question} (What database holds release storage?): Use duckdb.`,
      );
    }),
  );

  it.effect("leaves the question open on no match or a failed check, and checks once", () =>
    Effect.gen(function* () {
      const { tracker, ask, stateOf } = yield* setup;
      const earlier = yield* ask("gamma", "Which license for the parser?");
      yield* recordDecision(tracker, earlier, "The parser license is MIT.");
      let calls = 0;
      const answers: ReadonlyArray<Judge["judge"]> = [
        () => Effect.sync(() => ({ match: null, quote: "" })),
        () => Effect.fail(new JudgeError({ detail: "claude exited 1" })),
      ];
      for (const answer of answers) {
        const question = yield* ask("gamma", "Which license for the printer parser?");
        const check = answerFromDecision(tracker, question).pipe(
          Effect.provideService(DecisionJudge, {
            judge: (...args) => Effect.suspend(() => (calls++, answer(...args))),
          }),
        );
        expect(Option.isNone(yield* check)).toBe(true);
        expect(Option.isNone(yield* check)).toBe(true);
        expect(yield* stateOf(question)).toMatchObject({ status: "open" });
        expect((yield* stateOf(question)).logs).toHaveLength(1);
      }
      expect(calls).toBe(2);
    }),
  );

  it.effect("writes nothing when closing the question fails", () =>
    Effect.gen(function* () {
      const { tracker, ask, stateOf } = yield* setup;
      const earlier = yield* ask("delta", "Keep the legacy exporter?");
      yield* recordDecision(tracker, earlier, "Delete the legacy exporter.");
      const question = yield* ask("delta", "Is the legacy exporter kept?");
      const broken = {
        ...tracker,
        complete: () => Effect.fail(new TrackerError({ command: "done", detail: "no" })),
      };
      yield* Effect.flip(
        answerFromDecision(broken, question).pipe(
          Effect.provideService(DecisionJudge, agreeing().judge),
        ),
      );
      expect(yield* stateOf(question)).toEqual({ status: "open", from: undefined, logs: [] });
    }),
  );
});

layer(Layer.empty)("decision rules", (it) => {
  const decision = (task: string, answer: string) => ({ task, question: "q", answer });

  it.effect("checks only decisions that share words, at most five", () =>
    Effect.sync(() => {
      const many = Array.from({ length: 7 }, (_, n) => decision(`ts-${n}`, "ship the exporter"));
      expect(candidatesFor("exporter format?", many)).toHaveLength(5);
      expect(candidatesFor("license?", many)).toEqual([]);
    }),
  );

  it.effect("accepts only a candidate quoted in its own words", () =>
    Effect.sync(() => {
      const candidates = [decision("ts-1", "Use sqlite.")];
      expect(provenBy({ match: "ts-1", quote: "Use sqlite." }, candidates)?.task).toBe("ts-1");
      expect(provenBy({ match: "ts-1", quote: "Use postgres." }, candidates)).toBeUndefined();
      expect(provenBy({ match: "ts-1", quote: " " }, candidates)).toBeUndefined();
      expect(provenBy({ match: "ts-2", quote: "Use sqlite." }, candidates)).toBeUndefined();
    }),
  );
});
