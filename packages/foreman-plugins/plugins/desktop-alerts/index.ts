/**
 * desktop-alerts: a desktop notification and a sound when an agent becomes
 * blocked or finishes a turn nobody has seen. It follows the `Waiting` service,
 * so one process alerts once however many pages are open, and alerts with none.
 * The alerts follow the live options in `options.json`. Leave it out where the
 * program that runs the plugins alerts the operator itself.
 */
import { Effect, Option, Stream } from "effect";
import { readAlerts } from "foreman/alerts";
import { definePlugin } from "trellis";
import { arrivals, Waiting, type Item } from "../../src/attention.ts";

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

/** Announces each terminal that begins to need the operator. The first reading only sets the baseline. */
export const announce = (waiting: Stream.Stream<ReadonlyArray<Item>>, announcer: Announcer) =>
  waiting.pipe(
    Stream.mapAccum(
      (): Option.Option<ReadonlyMap<string, string>> => Option.none(),
      (noted, items) => {
        const next = arrivals(noted, items);
        return [Option.some(next.noted), next.raised] as const;
      },
    ),
    Stream.runForEach((item) => Effect.sync(() => announcer.raise(item))),
  );

export default definePlugin({
  id: "desktop-alerts",
  inject: { waiting: Waiting },
  activate: ({ waiting }) => announce(waiting, desktopAnnouncer()).pipe(Effect.forkScoped),
});
