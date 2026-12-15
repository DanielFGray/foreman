import { Console, Effect } from "effect";
import { Refused } from "./errors.ts";
import { callerRunOf, ignoredLine, RUN_ENV } from "./run-fence.ts";
import { Tracker } from "./tracker.ts";

/**
 * The run the calling agent was launched for, or undefined for a caller that
 * names none. Refuses a malformed id, so a bad credential never reads as an
 * unrestricted caller.
 */
export const callerRun = Effect.suspend(() => {
  const caller = callerRunOf(process.env);
  if (caller._tag === "Malformed") {
    return Effect.fail(
      new Refused({ detail: `${RUN_ENV} is "${caller.value}", which is no run id` }),
    );
  }
  return Effect.succeed(caller._tag === "Named" ? caller.run : undefined);
});

/**
 * Records that a write from a run that is not open changed nothing: a line in
 * the task's log, and one on stdout. `open` is the task's open run of the
 * caller's role, if any.
 */
export const ignoreStale = (
  task: string,
  write: string,
  caller: number,
  open: number | undefined,
) =>
  Effect.gen(function* () {
    const line = ignoredLine(write, caller, open);
    yield* (yield* Tracker).log(task, line);
    yield* Console.log(`${task}: ${line.replace(/^foreman: /, "")}`);
  });
