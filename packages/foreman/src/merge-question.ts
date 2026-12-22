import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { Refused, TrackerError } from "./errors.ts";
import type { Tracker } from "./tracker.ts";

/**
 * Merges the question `duplicate` into the open question `kept`: each task that
 * waits for `duplicate` waits for `kept` instead, both questions get a pointer
 * on their log, and `duplicate` is canceled. Whether the two ask the same thing
 * is the caller's judgement.
 *
 * The merge is one transaction on the tasks store, which takes the write lock:
 * another process cannot attach a task between the read of the waiting tasks
 * and the cancel, and a failure writes nothing. A later attach to `duplicate`
 * is refused by the store.
 */
export const mergeQuestion = (
  tracker: Pick<
    Tracker["Service"],
    "lookup" | "log" | "blocks" | "unblock" | "dependents" | "cancel"
  >,
  duplicate: string,
  kept: string,
): Effect.Effect<ReadonlyArray<string>, TrackerError | Refused, SqlClient.SqlClient> => {
  const writes = Effect.gen(function* () {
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
    if (duplicate === kept) return yield* refuse("a question cannot be merged into itself");
    const merged = yield* unresolvedQuestion(duplicate);
    const survivor = yield* unresolvedQuestion(kept);
    const waiting = yield* tracker.dependents(duplicate);
    for (const task of waiting) {
      yield* tracker.blocks(kept, task);
      yield* tracker.log(
        task,
        `The question ${duplicate} is merged into ${kept}. Read the answer on ${kept}.`,
      );
      yield* tracker.unblock(duplicate, task);
    }
    yield* tracker.log(kept, `Merged ${duplicate} into this question: ${merged.title}`);
    yield* tracker.log(duplicate, `Merged into ${kept}: ${survivor.title}`);
    yield* tracker.cancel(duplicate);
    return waiting;
  });
  return Effect.gen(function* () {
    // Only a tracker that lists a question's waiting tasks is in the store the
    // transaction covers. Ask before any write: `duplicate` alone does not say
    // where `kept` lives.
    yield* tracker.dependents(kept);
    const sql = yield* SqlClient.SqlClient;
    return yield* sql
      .withTransaction(writes)
      .pipe(
        Effect.catchTag("SqlError", (cause) =>
          Effect.fail(new TrackerError({ command: "merge-question", detail: String(cause) })),
        ),
      );
  });
};
