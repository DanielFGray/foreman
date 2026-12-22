import { Effect, Layer } from "effect";
import { FleetError } from "./errors.ts";
import { Fleet } from "./fleet.ts";

/**
 * A `Fleet` over no multiplexer, for a process that reads the world and starts
 * nothing: the roster and the terminals are empty, the caller is the
 * operator's, and every call that would open, start, steer or end an agent
 * fails with `FleetError`.
 *
 * A test of a dispatch the policy refuses uses it, and a front end that can
 * only report what a dispatch would do.
 */
export const idleFleet = Layer.succeed(Fleet, {
  open: () => idle("open"),
  attach: () => idle("attach"),
  spawn: () => idle("spawn"),
  roster: Effect.succeed([]),
  awaitTurn: () => Effect.void,
  sessionOf: () => Effect.succeedNone,
  say: () => idle("say"),
  screen: () => Effect.succeedNone,
  preview: () => idle("preview"),
  intake: () => idle("intake"),
  checkup: () => idle("checkup"),
  focus: () => idle("focus"),
  stop: () => idle("stop"),
  close: () => idle("close"),
  notify: () => Effect.void,
  callerRole: Effect.succeed("operator" as const),
  terminals: Effect.succeed([]),
});

const idle = (call: string) =>
  Effect.fail(new FleetError({ operation: call, detail: "no multiplexer: this fleet is idle" }));
