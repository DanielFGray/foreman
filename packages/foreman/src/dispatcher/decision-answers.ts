/**
 * The dispatcher's half of answering questions from recorded decisions: the
 * check each tick starts, the rows that show an answer, and taking one back
 * (`docs/design/chief-of-staff.md`). Only the tasks tracker takes part.
 */
import { Effect, FiberHandle, Option } from "effect";
import type { Item } from "tasks";
import { SqlClient } from "effect/sql";
import {
  answeredFrom,
  answerFromDecision,
  decisionsIn,
  isOpenQuestion,
  overruleAnswer,
} from "../decision-answer.ts";
import { DecisionJudge } from "../decision-judge.ts";
import { DispatcherState } from "./state.ts";
import { type Policy, trackerOf } from "../policy.ts";
import { Tracker } from "../tracker.ts";
import { Records } from "../records.ts";
import type { Active } from "./model.ts";

type Projects = ReadonlyArray<{ readonly name: string }>;

export const makeDecisionAnswers = Effect.gen(function* () {
  const tracker = yield* Tracker;
  const records = yield* Records;
  const sql = yield* SqlClient.SqlClient;
  const judge = yield* DecisionJudge;
  const { checking } = yield* DispatcherState;

  /** The questions of each project that takes part, one list a project. */
  const questionsIn = (projects: Projects, policy: Policy) =>
    Effect.forEach(
      projects.filter((project) => trackerOf(policy, project.name) === "tasks"),
      (project) =>
        tracker
          .labeled(project.name, "question")
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `reading ${project.name}'s questions failed: ${error.message}`,
              ).pipe(Effect.as<ReadonlyArray<Item>>([])),
            ),
          ),
    );

  const checkOpen = (projects: Projects, policy: Policy) =>
    Effect.gen(function* () {
      // A paused project takes no step, though its rows are still read.
      const running = projects.filter((project) => !policy.projects[project.name]?.paused);
      yield* Effect.forEach(
        yield* questionsIn(running, policy),
        Effect.fnUntraced(function* (questions) {
          // Read once a project for the whole check, and only when a question needs it.
          const decisions = yield* Effect.cached(decisionsIn(tracker, questions));
          yield* Effect.forEach(questions.filter(isOpenQuestion), (question) =>
            answerFromDecision(tracker, question.id, decisions).pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  `checking ${question.id} against decisions failed: ${error.message}`,
                ),
              ),
            ),
          );
        }),
      );
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(DecisionJudge, judge),
      Effect.asVoid,
    );

  /**
   * The answered questions the operator can still take back: those a task
   * still waits on the work of. Once every such task has closed, the answer is
   * spent and the row goes.
   */
  const rows = Effect.fnUntraced(function* (projects: Projects, policy: Policy) {
    const answered = (yield* questionsIn(projects, policy))
      .flat()
      .filter((question) => question.status === "done" && answeredFrom(question) !== undefined);
    const found = yield* Effect.forEach(answered, (question) =>
      Effect.gen(function* () {
        const waiting = yield* tracker.dependents(question.id);
        const live = yield* Effect.forEach(waiting, (id) => tracker.lookup(id));
        const unfinished = live.some(
          (task) =>
            Option.isSome(task) && task.value.status !== "done" && task.value.status !== "canceled",
        );
        if (!unfinished) return [];
        const item = yield* records.show(question.id);
        const row: Active = {
          task: item,
          worker: undefined,
          kind: undefined,
          cause: {
            _tag: "Answered",
            detail: `answered from decision ${answeredFrom(question)}`,
          },
        };
        return [row];
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`reading who waits for ${question.id} failed: ${error.message}`).pipe(
            Effect.as<ReadonlyArray<Active>>([]),
          ),
        ),
      ),
    );
    return found.flat();
  });

  return {
    /** Starts checking the open questions, unless a check is already running. */
    check: (projects: Projects, policy: Policy) =>
      FiberHandle.run(checking, checkOpen(projects, policy), { onlyIfMissing: true }).pipe(
        Effect.asVoid,
      ),
    rows,
    overrule: (question: string) =>
      overruleAnswer(tracker, question).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  };
});
