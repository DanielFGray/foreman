import { Effect, Option } from "effect";
import type { TrackerError } from "./errors.ts";
import { Refused } from "./errors.ts";
import type { Tracker } from "./tracker.ts";

/**
 * Merges the question `duplicate` into the open question `into`: each task that
 * waits for `duplicate` waits for `into` instead, both questions get a pointer
 * on their log, and `duplicate` is canceled. Whether the two ask the same thing
 * is the caller's judgement.
 *
 * Each task gets its new edge before it loses the old one, and the cancel goes
 * last, because a canceled task blocks nothing: a failure part way leaves every
 * waiting task held, and the same call again finishes the merge. A task that
 * starts waiting for `duplicate` during the call is not moved.
 */
export const mergeQuestion = (
  tracker: Pick<
    Tracker["Service"],
    "lookup" | "logs" | "log" | "blocks" | "unblock" | "dependents" | "cancel"
  >,
  duplicate: string,
  into: string,
): Effect.Effect<ReadonlyArray<string>, TrackerError | Refused> =>
  Effect.gen(function* () {
    const refuse = (detail: string) => new Refused({ detail });
    const unresolvedQuestion = (id: string) =>
      Effect.gen(function* () {
        const found = yield* tracker.lookup(id);
        if (Option.isNone(found)) return yield* refuse(`no task ${id}`);
        const task = found.value;
        if (!task.labels.includes("question")) return yield* refuse(`${id} is not a question`);
        if (task.status === "done" || task.status === "canceled") {
          return yield* refuse(`${id} is ${task.status}, so there is nothing to merge`);
        }
        return task;
      });
    /** Logs `entry` unless the log holds it, so a repeated merge adds no copy. */
    const logOnce = (id: string, entry: string) =>
      Effect.gen(function* () {
        if ((yield* tracker.logs(id)).some((log) => log.message === entry)) return;
        yield* tracker.log(id, entry);
      });

    if (duplicate === into) return yield* refuse("a question cannot be merged into itself");
    const merged = yield* unresolvedQuestion(duplicate);
    const survivor = yield* unresolvedQuestion(into);
    const waiting = yield* tracker.dependents(duplicate);
    for (const task of waiting) {
      yield* tracker.blocks(into, task);
      yield* logOnce(
        task,
        `The question ${duplicate} is merged into ${into}. Read the answer on ${into}.`,
      );
      yield* tracker.unblock(duplicate, task);
    }
    yield* logOnce(into, `Merged ${duplicate} into this question: ${merged.title}`);
    yield* logOnce(duplicate, `Merged into ${into}: ${survivor.title}`);
    yield* tracker.cancel(duplicate);
    return waiting;
  });
