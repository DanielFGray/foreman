/**
 * agent-attention: tells the operator which agents need them. It follows
 * `hc events`, raises a desktop notification and a sound when a terminal
 * becomes blocked or finishes a turn nobody has seen, and lists the terminals
 * that wait, oldest first, in slot `hud.right`; a row flies the canvas to the
 * terminal's card.
 *
 * It lives in the plugin host, which runs once per machine, so one process
 * notifies once however many canvases are open, and notifies with no canvas
 * open. The canvas draws the marks on cards and lots, hides settled cards and
 * binds the J key itself (`src/attention.gd`). Desktop alerts follow the live
 * options in `options.json`.
 */
import { Effect, Schema, Stream } from "effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { readAlerts } from "foreman/alerts";
import { definePlugin } from "../../src/plugin-host.ts";
import { FocusTerminal, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { arrivals, fold, queueOf, type Item, type Known } from "./attention.ts";

const RETRY = "2 seconds";

export const Row = Schema.Struct({
  address: Schema.String,
  urgency: Schema.Literals(["blocked", "done"]),
  title: Schema.String,
  since: Schema.Finite,
});

const Message = UiSchema.TaggedEnum({
  Updated: { items: Schema.Array(Row) },
  Clicked: { address: Schema.String },
});

/** The list of what needs the operator, fed by `items` (oldest first). */
export const AttentionList = (items: Stream.Stream<ReadonlyArray<Item>>) =>
  component({
    name: "AgentAttention",
    props: Schema.Struct({}),
    model: Schema.Struct({ items: Schema.Array(Row) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ items: [] }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ items }) => ({ items }),
        Clicked: ({ address }) => $.run(FocusTerminal.make({ address })),
      }),
    subscriptions: () => [
      Subscription.make(
        "attention",
        items.pipe(
          Stream.map((rows) => Message.Updated({ items: rows })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .stack(
          h.text(`agents waiting: ${model.items.length}`),
          model.items.map((item) =>
            h
              .button()
              .on("click", Message.Clicked({ address: item.address }))
              .children(`${item.urgency}  ${item.title}`),
          ),
        )
        .gap(4),
  });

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
  activate: (context) =>
    Effect.gen(function* () {
      const waiting = yield* SubscriptionRef.make<ReadonlyArray<Item>>([]);
      const items = Stream.concat(
        Stream.fromEffect(SubscriptionRef.get(waiting)),
        SubscriptionRef.changes(waiting),
      );
      yield* context.view(viewOf("list", "hud.right", AttentionList(items)));
      yield* watch(hcLines, waiting, desktopAnnouncer()).pipe(Effect.forkScoped);
    }),
});
