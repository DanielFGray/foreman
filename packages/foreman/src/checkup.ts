/**
 * The morning checkup: the agent that takes the operator through what the
 * fleet needs from them (`docs/design/checkup.md`).
 */
import { Clock, Console, Effect, Path } from "effect";
import { Fleet } from "./fleet.ts";
import { Prompts } from "./prompt.ts";
import { PRUNE_BATCH, PRUNE_IDLE_DAYS } from "./prune-candidates.ts";

/** The values `prompts/checkup.md` is rendered with. */
export const checkupValues = (day: string) => ({
  day,
  idle_days: String(PRUNE_IDLE_DAYS),
  batch: String(PRUNE_BATCH),
});

/** Starts today's checkup in the checkout this code runs from, at most once a day. */
export const startCheckup = Effect.gen(function* () {
  const path = yield* Path.Path;
  const checkout = path.resolve(import.meta.dirname, "../../..");
  const now = new Date(yield* Clock.currentTimeMillis);
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  const instructions = yield* (yield* Prompts).template("checkup", checkupValues(day));
  const result = yield* (yield* Fleet).checkup({ checkout, day, instructions });
  // Stderr: a policy command's stdout is the policy it wrote.
  if (result.started)
    yield* Console.error(`checkup ${day}: started in hc terminal ${result.address}`);
});
