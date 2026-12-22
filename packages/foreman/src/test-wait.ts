/**
 * How tests wait. A test waits for the event it needs, never a fixed time: the
 * time an event takes depends on how busy the machine is. The only timeout a
 * test keeps is a hang guard, far above the normal time.
 */
import { Duration, Effect } from "effect";

/**
 * How long a test waits for something that normally happens at once before it
 * calls the run hung. Vitest's test timeout is 60 s (`testTimeout` in
 * vitest.config.ts); this stays below it.
 */
export const HANG_GUARD = Duration.seconds(30);
export const HANG_GUARD_MILLIS = Duration.toMillis(HANG_GUARD);

/**
 * Succeeds once `check` holds. It looks again every 2 ms of real time, outside
 * Effect's clock, so it waits on real I/O even in a test whose clock is the
 * TestClock; at the hang guard it dies, naming `what`.
 */
export const waitFor = <E, R>(check: Effect.Effect<boolean, E, R>, what = "the awaited state") =>
  Effect.gen(function* () {
    const deadline = Date.now() + HANG_GUARD_MILLIS;
    while (!(yield* check)) {
      if (Date.now() > deadline) return yield* Effect.die(new Error(`hung waiting for ${what}`));
      yield* Effect.promise(() => Bun.sleep(2));
    }
  });

/** `waitFor` over a plain condition, such as one on what a fake has recorded. */
export const until = (check: () => boolean, what?: string) => waitFor(Effect.sync(check), what);

/**
 * Lets every fiber that work already started run to its next wait. It counts
 * turns of the event loop, not time, so a busy machine cannot cut it short.
 * Effect schedules a fiber's next step on a turn of its own, so a chain of
 * fibers that wake one another needs one turn per link.
 */
export const quiet = (turns = 64) =>
  Effect.promise(async () => {
    for (let turn = 0; turn < turns; turn++) {
      await new Promise<void>((resume) => setImmediate(resume));
    }
  });

/**
 * Succeeds once something accepts connections on `port`, so a test starts its
 * client after the server has bound it. Any HTTP answer counts, even a refusal,
 * so it cannot tell a server from the previous one still closing: every test
 * file takes a port of its own.
 */
export const listening = (port: number) =>
  waitFor(
    Effect.promise(() =>
      fetch(`http://127.0.0.1:${port}/`).then(
        () => true,
        () => false,
      ),
    ),
    `something to listen on port ${port}`,
  );
