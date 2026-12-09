import { Context, Duration, Effect, FileSystem, Layer, Path, Schedule, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { storePath } from "tasks";
import { hcEventWake, NOTHING_KNOWN } from "./hc-events.ts";

/**
 * Cheap events that say the world may have changed. A signal carries no data:
 * the dispatcher's tick still reads everything, so a lost signal costs delay
 * and never correctness, because the safety poll ticks anyway.
 *
 * The run loop turns this stream into wakes. Tests provide a stream they push
 * into, and hosts that do not run the loop need none.
 */
export class Signals extends Context.Service<Signals, { readonly stream: Stream.Stream<void> }>()(
  "Signals",
) {
  /** No signals: only the safety poll and the dispatcher's own commands wake the loop. */
  static readonly silent = Signals.fromStream(Stream.never);

  /** The signals a stream carries. */
  static fromStream(stream: Stream.Stream<void>) {
    return Layer.succeed(Signals, { stream });
  }

  /** The task store's files and `hc events`, which is what `foreman serve` listens to. */
  static readonly live = Layer.effect(
    Signals,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const provided = Context.make(FileSystem.FileSystem, fs).pipe(
        Context.add(Path.Path, path),
        Context.add(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      return {
        stream: Stream.merge(storeSignals, hcSignals).pipe(Stream.provideContext(provided)),
      };
    }),
  );
}

/**
 * One signal for each write to the task store file `file` or its write-ahead
 * log. The store runs in WAL mode, so a commit appends to the `-wal` file and
 * the main file changes only at a checkpoint: both are watched, through their
 * directory, which also sees a file that is replaced. A watch that cannot start
 * (a missing directory, the inotify limit) is logged once and ends the stream;
 * the safety poll carries on.
 */
export const storeSignalsAt = (
  file: string,
): Stream.Stream<void, never, FileSystem.FileSystem | Path.Path> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const names = new Set([path.basename(file), `${path.basename(file)}-wal`]);
      return fs.watch(path.dirname(file)).pipe(
        Stream.filter((event) => names.has(path.basename(event.path))),
        Stream.as(undefined),
      );
    }),
  ).pipe(Stream.catchCause((cause) => stopped("the task store's file watch", cause)));

/** `storeSignalsAt` the task store's file, resolved as the store resolves it (`TASKS_DB`, else `~/.tasks/tasks.db`). */
export const storeSignals: Stream.Stream<void, never, FileSystem.FileSystem | Path.Path> =
  Stream.unwrap(Effect.map(storePath, storeSignalsAt)).pipe(
    Stream.catchCause((cause) => stopped("the task store's path", cause)),
  );

/**
 * One signal for each line of `hc events` that changes something a tick reads
 * (`hcEventWake`). When hc exits, it is started again after a wait that doubles
 * from one second to half a minute; its first line, a snapshot, wakes.
 */
export const hcSignals: Stream.Stream<void, never, ChildProcessSpawner.ChildProcessSpawner> =
  Stream.unwrap(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return hcEvents(spawner);
    }),
  );

const HC_RESTART = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const hcEvents = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) => {
  const session = Stream.unwrap(
    spawner
      .spawn(ChildProcess.make("hc", ["events", "--json"], { stdin: "ignore", stderr: "ignore" }))
      .pipe(
        Effect.map((process) =>
          Stream.decodeText(process.stdout).pipe(
            Stream.splitLines,
            Stream.mapAccum(
              () => NOTHING_KNOWN,
              (known, line) => {
                const [next, wake] = hcEventWake(known, line);
                return [next, wake ? [undefined] : []] as const;
              },
            ),
            // The stream ends when hc does; a restart needs it to fail.
            Stream.concat(Stream.fail("hc events ended")),
          ),
        ),
      ),
  );
  return session.pipe(
    Stream.tapError((error) =>
      Effect.logWarning(`hc events stopped (${error}); starting it again`),
    ),
    Stream.retry(HC_RESTART),
    Stream.catchCause((cause) => stopped("hc events", cause)),
  );
};

/** Logs that a signal source is gone, and ends its stream. */
const stopped = (source: string, cause: unknown) =>
  Stream.fromEffect(
    Effect.logWarning(`${source} stopped; only the safety poll will notice changes`, cause),
  ).pipe(Stream.drain);
