import { Effect, Layer } from "effect";
import { FleetError } from "./errors.ts";
import { Fleet, type Worker } from "./fleet.ts";

/**
 * A Fleet for tests of verbs that never start an agent: it answers who the
 * caller is, and refuses every call that would reach hc. `worker` says whether
 * the caller is inside a fleet worker's terminal.
 */
export const callerFleet = (worker: boolean, overrides: Partial<Fleet["Service"]> = {}) =>
  Layer.succeed(
    Fleet,
    Fleet.of({
      open: () => Effect.fail(new FleetError({ operation: "open", detail: "unused" })),
      attach: () => Effect.fail(new FleetError({ operation: "attach", detail: "unused" })),
      spawn: () => Effect.fail(new FleetError({ operation: "spawn", detail: "unused" })),
      roster: Effect.succeed([] as ReadonlyArray<Worker>),
      awaitTurn: () => Effect.void,
      sessionOf: () => Effect.succeedNone,
      say: () => Effect.void,
      screen: () => Effect.succeedNone,
      preview: () => Effect.succeed("preview"),
      intake: () => Effect.succeed({ address: "intake", started: true }),
      focus: () => Effect.void,
      stop: () => Effect.void,
      close: () => Effect.void,
      notify: () => Effect.void,
      inWorker: Effect.succeed(worker),
      terminals: Effect.succeed([]),
      checkup: () => Effect.fail(new FleetError({ operation: "checkup", detail: "unused" })),
      ...overrides,
    }),
  );
