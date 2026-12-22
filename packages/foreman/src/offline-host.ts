import { Effect, Layer } from "effect";
import { DecisionJudge, JudgeError } from "./decision-judge.ts";
import { Machine } from "./machine.ts";
import { Prompts } from "./prompt.ts";
import { Quota } from "./quota.ts";
import { spendsName, type Spends } from "./account.ts";

/** A Quota that reports no allowance and asks no provider, so a test never reaches the network. */
export const noQuota = Layer.succeed(Quota, {
  usage: (spends: Spends) =>
    Effect.succeed({ account: spendsName(spends), plan: undefined, allowances: [] }),
});

/** A check that asks no model and leaves every question open. */
const noJudge = Layer.succeed(DecisionJudge, {
  judge: () => Effect.fail(new JudgeError({ detail: "offline: no model to ask" })),
});

/**
 * The host services a one-shot Dispatcher needs beyond the store and the
 * fleet, for tests: `noQuota` and `noJudge`, with the real prompt templates and memory
 * reading.
 */
export const offlineHost = Layer.mergeAll(Prompts.Default, Machine.Default, noQuota, noJudge);
