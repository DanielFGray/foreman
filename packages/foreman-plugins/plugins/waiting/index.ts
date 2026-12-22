/**
 * waiting: the agents that need the operator, as the `Waiting` service
 * (`src/attention.ts`). It follows `hc events` once for every plugin and page:
 * `needs-you` lists the terminals beside foreman's alerts, and
 * `desktop-alerts` announces them.
 */
import { Effect, Stream } from "effect";
import { definePlugin, provide } from "trellis";
import { fold, queueOf, Waiting, type Known } from "../../src/attention.ts";

const RETRY = "2 seconds";

export default definePlugin({
  id: "waiting",
  provide: [Waiting],
  activate: () =>
    waitingOf(hcLines).pipe(
      Stream.share({ capacity: "unbounded", replay: 1 }),
      Effect.flatMap((waiting) => provide(Waiting, waiting)),
    ),
});

/**
 * The terminals that need the operator, from the lines hc writes. A line that
 * changes nothing about them is not a change.
 */
export const waitingOf = (lines: Stream.Stream<string>) =>
  lines.pipe(
    Stream.scan((): Known => new Map(), fold),
    // The state before hc's first line says nothing yet.
    Stream.drop(1),
    Stream.map(queueOf),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
  );

/**
 * The lines of `hc events --json`, forever: when hc ends the stream (a server
 * restart) it starts again after RETRY. The first line of each run is a
 * snapshot of every live terminal.
 */
export const hcLines: Stream.Stream<string> = Stream.suspend(() =>
  Stream.fromAsyncIterable(runOnce(), () => undefined),
).pipe(
  Stream.catchCause(() => Stream.empty),
  Stream.concat(Stream.fromEffect(Effect.sleep(RETRY)).pipe(Stream.drain)),
  Stream.forever,
);

async function* runOnce(): AsyncGenerator<string> {
  const child = Bun.spawn(["hc", "events", "--json"], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
  });
  try {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of child.stdout) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      yield* lines.filter((line) => line !== "");
    }
  } finally {
    child.kill();
  }
}
