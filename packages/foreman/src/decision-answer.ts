/**
 * Answering a question task from an earlier operator decision, and taking such
 * an answer back. The match rule, what counts as a decision, and the limits are
 * in `docs/design/chief-of-staff.md`.
 */
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { Refused, TrackerError } from "./errors.ts";
import { DecisionJudge, type Decision, type Verdict } from "./decision-judge.ts";
import { valueOf } from "./records.ts";
import type { Tracker } from "./tracker.ts";

/** Starts the log line that records the operator's own answer to a question. */
export const DECISION_LINE = "Operator decision: ";
/** Starts the log line on a question foreman answered from a decision. */
export const ANSWERED_LINE = "Answered from the operator's decision on ";
/** Starts the log line on a question that was checked and left to the operator. */
const CHECKED_LINE = "foreman: checked the recorded decisions: ";
/** The label kind on a question answered from a decision: `answered-from:<task>`. */
export const ANSWERED_FROM = "answered-from";

const CANDIDATES = 5;

export const answeredFrom = (item: { readonly labels: ReadonlyArray<string> }) =>
  item.labels.flatMap((label) => valueOf(label, ANSWERED_FROM) ?? [])[0];

export const isOpenQuestion = (item: {
  readonly labels: ReadonlyArray<string>;
  readonly status: string;
}): boolean =>
  item.labels.includes("question") && item.status !== "done" && item.status !== "canceled";

/**
 * The decisions worth a model check: those that share the most words with the
 * question, best first. A decision that shares none is never checked.
 */
export const candidatesFor = (
  question: string,
  decisions: ReadonlyArray<Decision>,
): ReadonlyArray<Decision> => {
  const asked = wordsOf(question);
  return decisions
    .map((decision) => ({
      decision,
      shared: [...wordsOf(`${decision.question} ${decision.answer}`)].filter((word) =>
        asked.has(word),
      ).length,
    }))
    .filter(({ shared }) => shared > 0)
    .sort((first, second) => second.shared - first.shared)
    .slice(0, CANDIDATES)
    .map(({ decision }) => decision);
};

const STOP_WORDS = new Set(
  "the and for with from that this what which when does should can may are was not its into than then only".split(
    " ",
  ),
);

const wordsOf = (text: string): ReadonlySet<string> =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (word) => word.length > 2 && !STOP_WORDS.has(word),
    ),
  );

/** The decision a verdict proves: it names a candidate and quotes its answer. */
export const provenBy = (
  verdict: Verdict,
  candidates: ReadonlyArray<Decision>,
): Decision | undefined => {
  const quote = verdict.quote.trim();
  if (quote === "") return undefined;
  return candidates.find(
    (candidate) => candidate.task === verdict.match && candidate.answer.includes(quote),
  );
};

/** The decisions the operator recorded on closed questions of one project. */
export const decisionsIn = Effect.fnUntraced(function* (
  tracker: Pick<Tracker["Service"], "labeled" | "logs">,
  project: string,
) {
  const closed = (yield* tracker.labeled(project, "question")).filter(
    (item) => item.status === "done",
  );
  const found = yield* Effect.forEach(closed, (item) =>
    tracker.logs(item.id).pipe(
      Effect.map((logs): ReadonlyArray<Decision> => {
        const line = logs.findLast((log) => log.message.startsWith(DECISION_LINE));
        return line === undefined
          ? []
          : [
              {
                task: item.id,
                question: item.title,
                answer: line.message.slice(DECISION_LINE.length),
              },
            ];
      }),
    ),
  );
  return found.flat();
});

type Writes = Pick<
  Tracker["Service"],
  "lookup" | "log" | "logs" | "labeled" | "label" | "unlabel" | "complete" | "reopen" | "dependents"
>;

/** Runs the writes in one transaction on the tasks store, so a failure writes nothing. */
const atomically = <A, E, R>(command: string, writes: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql
      .withTransaction(writes)
      .pipe(
        Effect.catchTag("SqlError", (cause) =>
          Effect.fail(new TrackerError({ command, detail: String(cause) })),
        ),
      );
  });

/**
 * The question, refused unless it is one of the tasks store: only that tracker
 * lists a task's dependents, and only its writes the transaction covers.
 */
const questionNamed = Effect.fnUntraced(function* (tracker: Writes, id: string) {
  yield* tracker.dependents(id);
  const found = yield* tracker.lookup(id);
  if (Option.isNone(found)) return yield* new Refused({ detail: `no task ${id}` });
  if (!found.value.labels.includes("question")) {
    return yield* new Refused({ detail: `${id} is not a question` });
  }
  return found.value;
});

const openQuestionNamed = (tracker: Writes, id: string) =>
  questionNamed(tracker, id).pipe(
    Effect.filterOrFail(
      isOpenQuestion,
      (task) => new Refused({ detail: `${id} is ${task.status}` }),
    ),
  );

/**
 * Writes `line` on every task that waits for the question: an agent on such a
 * task reads its log, not the question's.
 */
const tellWaiting = Effect.fnUntraced(function* (tracker: Writes, id: string, line: string) {
  yield* Effect.forEach(yield* tracker.dependents(id), (waiting) => tracker.log(waiting, line));
});

/** Records the operator's answer to an open question and closes it. */
export const recordDecision = (tracker: Writes, id: string, answer: string) =>
  atomically(
    "answer",
    Effect.gen(function* () {
      const question = yield* openQuestionNamed(tracker, id);
      // An overruled question keeps no claim to the decision that answered it.
      const from = answeredFrom(question);
      if (from !== undefined) yield* tracker.unlabel(id, `${ANSWERED_FROM}:${from}`);
      yield* tracker.log(id, `${DECISION_LINE}${answer}`);
      yield* tellWaiting(tracker, id, `The operator answered ${id} (${question.title}): ${answer}`);
      yield* tracker.complete(id);
    }),
  );

/**
 * Checks an open question against the decisions recorded in its project, and
 * closes it when one of them names the same choice. A question is checked once:
 * the line written here, match or not, is what a later call reads. Answers the
 * decision's task, or nothing when the question stays with the operator.
 */
export const answerFromDecision = <E = never, R = never>(
  tracker: Writes,
  id: string,
  decisions?: (project: string) => Effect.Effect<ReadonlyArray<Decision>, E, R>,
) =>
  Effect.gen(function* () {
    const question = yield* openQuestionNamed(tracker, id);
    const logs = yield* tracker.logs(id);
    const checked = logs.some(
      (log) => log.message.startsWith(CHECKED_LINE) || log.message.startsWith(ANSWERED_LINE),
    );
    if (checked) return Option.none<string>();
    const candidates = candidatesFor(
      `${question.title} ${question.description}`,
      yield* decisions === undefined
        ? decisionsIn(tracker, question.project)
        : decisions(question.project),
    );
    // Nothing to check is not recorded, so a later decision is still tried.
    if (candidates.length === 0) return Option.none<string>();
    const { judge } = yield* DecisionJudge;
    const outcome = yield* judge(
      { title: question.title, description: question.description },
      candidates,
    ).pipe(
      Effect.map((verdict) => ({ decision: provenBy(verdict, candidates), quote: verdict.quote })),
      // A failed check is recorded too, so a broken CLI is not called every tick.
      Effect.catch((error) =>
        tracker
          .log(id, `${CHECKED_LINE}the check failed: ${error.message}`)
          .pipe(Effect.as(undefined)),
      ),
    );
    if (outcome === undefined) return Option.none<string>();
    const { decision, quote } = outcome;
    if (decision === undefined) {
      yield* tracker.log(id, `${CHECKED_LINE}none names this choice.`);
      return Option.none<string>();
    }
    return yield* atomically(
      "answer-from-decision",
      Effect.gen(function* () {
        // The operator may have answered while the model ran.
        yield* openQuestionNamed(tracker, id);
        yield* tracker.label(id, `${ANSWERED_FROM}:${decision.task}`);
        yield* tracker.log(id, `${ANSWERED_LINE}${decision.task}: ${quote.trim()}`);
        yield* tellWaiting(
          tracker,
          id,
          `${id} (${question.title}) was answered from the operator's decision on ${decision.task}: ${quote.trim()}`,
        );
        yield* tracker.complete(id);
        return Option.some(decision.task);
      }),
    );
  });

/**
 * Takes back an answer foreman gave: the question opens again for the operator,
 * and the tasks it blocks wait for it. It is not checked a second time.
 */
export const overruleAnswer = (tracker: Writes, id: string) =>
  atomically(
    "overrule",
    Effect.gen(function* () {
      const question = yield* questionNamed(tracker, id);
      const from = answeredFrom(question);
      if (from === undefined) {
        return yield* new Refused({ detail: `${id} was not answered from a decision` });
      }
      yield* tracker.unlabel(id, `${ANSWERED_FROM}:${from}`);
      yield* tracker.reopen(id);
      yield* tracker.log(id, `Overruled the answer from the decision on ${from}.`);
      yield* tellWaiting(
        tracker,
        id,
        `The answer to ${id} (${question.title}) from the decision on ${from} was overruled: it waits for the operator again.`,
      );
    }),
  );
