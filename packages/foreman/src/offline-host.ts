import { Effect, Layer } from "effect";
import { Machine } from "./machine.ts";
import { Prompts } from "./prompt.ts";
import { Quota } from "./quota.ts";

/** A Quota that reports no allowance and asks no provider, so a test never reaches the network. */
export const noQuota = Layer.succeed(Quota, {
  usage: (provider: string) => Effect.succeed({ provider, plan: undefined, allowances: [] }),
});

/**
 * The host services a one-shot Dispatcher needs beyond the store and the
 * fleet, for tests: `noQuota`, with the real prompt templates and memory
 * reading.
 */
export const offlineHost = Layer.mergeAll(Prompts.Default, Machine.Default, noQuota);
