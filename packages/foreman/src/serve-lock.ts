import { dlopen, FFIType } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { Data, Effect, Schedule, type Scope } from "effect";

/** Another process holds the serve lock, so it runs the dispatcher already. */
export class ServeRunning extends Data.TaggedError("ServeRunning")<{ readonly lock: string }> {
  override get message() {
    return `another foreman serve runs already (it holds ${this.lock})`;
  }
}

/** The lock beside the file serve publishes, so FOREMAN_STATE moves both. */
export const lockPath = (published: string) => join(dirname(published), "serve.lock");

/** Shared by serve and one-shot quota probes to prevent overlapping probes. */
export const quotaProbeLockPath = (published: string) =>
  join(dirname(published), "quota-probe.lock");

/**
 * Holds an exclusive flock(2) on `path` until the scope closes.
 *
 * flock, not a file that exists or a pid inside it: the kernel releases the
 * lock when the process dies in any way, so a crash or SIGKILL leaves no stale
 * lock to clear by hand, and no check of a pid can race a pid reused.
 */
export const holdLock = (path: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const fd = yield* Effect.try({
        try: () => {
          mkdirSync(dirname(path), { recursive: true });
          return openSync(path, "a");
        },
        catch: (error) => new LockError({ lock: path, detail: String(error) }),
      });
      if (libc().symbols.flock(fd, LOCK_EX | LOCK_NB) === 0) return fd;
      closeSync(fd);
      return yield* new ServeRunning({ lock: path });
    }),
    (fd) => Effect.sync(() => closeSync(fd)),
  );

/** Whether a serve holds the lock, even while its dispatcher is in a long tick. */
export const serveRunning = (statePath: string) =>
  Effect.scoped(holdLock(lockPath(statePath))).pipe(
    Effect.as(false),
    Effect.catchTag("ServeRunning", () => Effect.succeed(true)),
  );

/** Waits for a one-shot probe to finish, but refuses when another serve owns the gate. */
export const holdQuotaProbeLock = (
  published: string,
): Effect.Effect<number, ServeRunning | LockError, Scope.Scope> =>
  retryProbeLock(published).pipe(
    Effect.catchTag("ProbeLockBusy", (error) =>
      Effect.fail(new ServeRunning({ lock: error.lock })),
    ),
  );

class ProbeLockBusy extends Data.TaggedError("ProbeLockBusy")<{ readonly lock: string }> {}

const retryProbeLock = (
  published: string,
): Effect.Effect<number, ServeRunning | LockError | ProbeLockBusy, Scope.Scope> =>
  holdLock(quotaProbeLockPath(published)).pipe(
    Effect.catchTag(
      "ServeRunning",
      (busy): Effect.Effect<number, ServeRunning | LockError | ProbeLockBusy, Scope.Scope> =>
        serveRunning(published).pipe(
          Effect.flatMap((running): Effect.Effect<number, ServeRunning | ProbeLockBusy> =>
            running
              ? Effect.fail(new ServeRunning({ lock: lockPath(published) }))
              : Effect.fail(new ProbeLockBusy({ lock: busy.lock })),
          ),
        ),
    ),
    Effect.retry({
      schedule: Schedule.spaced("100 millis"),
      while: (error): error is ProbeLockBusy => error._tag === "ProbeLockBusy",
    }),
  );

/** The lock file could not be opened at all. */
export class LockError extends Data.TaggedError("LockError")<{
  readonly lock: string;
  readonly detail: string;
}> {
  override get message() {
    return `foreman serve could not open its lock ${this.lock}: ${this.detail}`;
  }
}

const LOCK_EX = 2;
const LOCK_NB = 4;

let opened: ReturnType<typeof openLibc> | undefined;
const libc = () => (opened ??= openLibc());
const openLibc = () =>
  dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
