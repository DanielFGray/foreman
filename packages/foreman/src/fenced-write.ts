import { Effect } from "effect";
import type { AgentRole } from "./fleet.ts";
import { Refused } from "./errors.ts";
import { callerRunOf, ignoredLine, refusalOf, RUN_ENV, type Write } from "./run-fence.ts";
import { Records } from "./records.ts";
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
 * Fails with a write the fence refused, whose audit line is already in the
 * task's log. A refusal fails, so a harness plugin or an agent that reads the
 * exit code never takes it as written.
 */
export const fencedOut = (task: string, line: string) =>
  Effect.fail(new Refused({ detail: `${task}: ${line.replace(/^foreman: /, "")}` }));

/**
 * Refuses a write from run `caller` that the fence dropped: one line in the
 * task's log naming the write, the run and why, then a failure. The reason
 * comes from the task's runs as they stand now; a run that still reads as
 * able to write was refused by the store because it is no run of `role`.
 */
export const refuseFenced = (task: string, write: Write, caller: number, role: AgentRole) =>
  Effect.gen(function* () {
    const { runs } = yield* (yield* Records).show(task);
    const line =
      refusalOf(runs, caller, write) ?? ignoredLine(write, caller, `it is no ${role} run`);
    yield* (yield* Tracker).log(task, line);
    return yield* fencedOut(task, line);
  });
