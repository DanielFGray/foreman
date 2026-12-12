import { Effect, Layer } from "effect";
import { Machine } from "./machine.ts";
import { Prompts } from "./prompt.ts";
import { Quota } from "./quota.ts";
import { spendsName, type Spends } from "./account.ts";

/** A Quota that reports no allowance and asks no provider, so a test never reaches the network. */
export const noQuota = Layer.succeed(Quota, {
  usage: (spends: Spends) =>
    Effect.succeed({ account: spendsName(spends), plan: undefined, allowances: [] }),
});

/**
 * The host services a one-shot Dispatcher needs beyond the store and the
 * fleet, for tests: `noQuota`, with the real prompt templates and memory
 * reading.
 */
export const offlineHost = Layer.mergeAll(Prompts.Default, Machine.Default, noQuota);
