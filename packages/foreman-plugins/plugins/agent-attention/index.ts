/**
 * agent-attention: tells the operator which agents need them. It follows
 * `hc events`, raises a desktop notification and a sound when a terminal
 * becomes blocked or finishes a turn nobody has seen, and provides the
 * terminals that wait, oldest first, as the `Waiting` service; `needs-you`
 * lists them beside foreman's alerts.
 *
 * It lives in the plugin host, which runs once per machine, so one process
 * notifies once however many canvases are open, and notifies with no canvas
 * open. The canvas draws the marks on cards and lots, hides settled cards and
 * binds the J key itself (`src/attention.gd`). Desktop alerts follow the live
 * options in `options.json`.
 */
import { Effect, Stream } from "effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { readAlerts } from "foreman/alerts";
import { definePlugin } from "../../src/plugin-host.ts";
import { arrivals, fold, queueOf, Waiting, type Item, type Known } from "./attention.ts";

const RETRY = "2 seconds";

/** What the plugin does to the desktop: a notification and a sound. Injected so a test starts no process. */
export interface Announcer {
  readonly raise: (item: Item) => void;
}

const SOUND = { blocked: "dialog-warning", done: "complete" } as const;

/** Runs `notify-send` and `canberra-gtk-play`; a desktop without them stays silent. */
export const desktopAnnouncer = (
  run: (argv: string[]) => void = launch,
  directory?: string,
): Announcer => ({
  raise: (item) => {
    const { notifications, sounds } = readAlerts(directory);
    if (notifications) {
      const what = item.urgency === "blocked" ? "needs you" : "finished";
      run([
        "notify-send",
        "--app-name=foreman",
        "--hint=boolean:suppress-sound:true",
        "--",
        `foreman: ${item.title} ${what}`,
        item.address,
      ]);
    }
    if (sounds) run(["canberra-gtk-play", "--id", SOUND[item.urgency]]);
  },
});

function launch(argv: string[]) {
  try {
    Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  } catch {
    // A missing desktop program must not stop the other channel or the waiting list.
  }
}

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

/**
 * Follows `lines`, keeps the terminals they describe in `known`, and announces
 * each terminal that begins to need the operator. The first reading only sets
 * the baseline; after a reconnect the terminals already noted are not
 * announced again.
 */
export const watch = (
  lines: Stream.Stream<string>,
  known: SubscriptionRef.SubscriptionRef<ReadonlyArray<Item>>,
  announcer: Announcer,
) =>
  Effect.suspend(() => {
    let terminals: Known = new Map();
    let noted: ReadonlyMap<string, string> | undefined;
    return lines.pipe(
      Stream.runForEach((line) => {
        terminals = fold(terminals, line);
        const result = arrivals(noted, terminals);
        noted = result.noted;
        for (const item of result.raised) announcer.raise(item);
        return SubscriptionRef.set(known, queueOf(terminals));
      }),
    );
  });

export default definePlugin({
  id: "agent-attention",
  provide: [Waiting],
  activate: (context) =>
    Effect.gen(function* () {
      const waiting = yield* SubscriptionRef.make<ReadonlyArray<Item>>([]);
      yield* watch(hcLines, waiting, desktopAnnouncer()).pipe(Effect.forkScoped);
      yield* context.provide(
        Waiting,
        Stream.concat(
          Stream.fromEffect(SubscriptionRef.get(waiting)),
          SubscriptionRef.changes(waiting),
        ),
      );
    }),
});
