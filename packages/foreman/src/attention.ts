import { Stream } from "effect";

/**
 * What needs the operator, from every source: a tracker, a code host, the
 * terminals. A source is an adapter that streams its whole current list, and
 * `merge` puts the latest list of every source into one order. See
 * docs/attention.md for the item shape and the order.
 */

export type AttentionKind = "blocked" | "error" | "gate" | "question" | "proposals";

/** Where the operator goes to act on an item. Each target carries only its own address. */
export type OpenTarget =
  | { readonly _tag: "terminal"; readonly address: string }
  | { readonly _tag: "task"; readonly id: string }
  | { readonly _tag: "url"; readonly href: string };

interface ItemBase {
  /** Identifies the item across readings; unique within its source. */
  readonly key: string;
  /** One line for the operator. */
  readonly reason: string;
  /** When the item began, ms since the epoch. Older items rank first within a group. */
  readonly since: number;
  readonly project?: string;
  /** The task the item concerns, when it concerns one, whatever `open` points at. */
  readonly task?: string;
  /** The terminal the item concerns, when it concerns one, whatever `open` points at. */
  readonly terminal?: string;
  readonly open: OpenTarget;
}

/** A question carries its priority, 1 the most urgent (the tasks convention). Only questions are ordered by it. */
export type AttentionItem =
  | (ItemBase & { readonly kind: Exclude<AttentionKind, "question"> })
  | (ItemBase & { readonly kind: "question"; readonly priority: 1 | 2 | 3 });

/** How a source fails: one line for the operator. Any `Error` fits. */
export interface AttentionFailure {
  readonly message: string;
}

/** A source: the whole current list each time it changes. A failure ends the stream. */
export interface AttentionSource {
  /** Names the source in its failure problem. */
  readonly name: string;
  readonly items: Stream.Stream<ReadonlyArray<AttentionItem>, AttentionFailure>;
}

/** The latest state of one source: its list, or the failure that replaced it. */
export type Reading =
  | {
      readonly _tag: "Items";
      readonly source: string;
      readonly items: ReadonlyArray<AttentionItem>;
    }
  | { readonly _tag: "Failed"; readonly source: string; readonly message: string };

export interface Problem {
  readonly source: string;
  readonly message: string;
}

/** A merged item names its source, so a key that two sources share still identifies one item. */
export type MergedItem = AttentionItem & { readonly source: string };

export interface Attention {
  readonly items: ReadonlyArray<MergedItem>;
  /** One per failed source. A failed source's items are absent from `items`. */
  readonly problems: ReadonlyArray<Problem>;
}

/** Group rank: blocked and error share the first group, so they sort together by age. */
const GROUP: Record<AttentionKind, number> = {
  blocked: 0,
  error: 0,
  gate: 1,
  question: 2,
  proposals: 3,
};

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const order = (a: MergedItem, b: MergedItem): number => {
  const group = GROUP[a.kind] - GROUP[b.kind];
  if (group !== 0) return group;
  if (a.kind === "question" && b.kind === "question" && a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  return a.since - b.since || compare(a.source, b.source) || compare(a.key, b.key);
};

/**
 * The one merged list. Pure: the caller keeps each source's latest reading and
 * passes all of them, so an order never depends on which source answered first.
 */
export const merge = (readings: ReadonlyArray<Reading>): Attention => ({
  items: readings
    .flatMap((reading) =>
      reading._tag === "Items"
        ? reading.items.map((item): MergedItem => ({ ...item, source: reading.source }))
        : [],
    )
    .toSorted(order),
  problems: readings.flatMap((reading) =>
    reading._tag === "Failed" ? [{ source: reading.source, message: reading.message }] : [],
  ),
});

/**
 * A source's stream as readings. A stream error becomes one failed reading as
 * the stream's last element, so the consumer keeps that reading as the
 * source's latest.
 */
export const readingsOf = (source: AttentionSource): Stream.Stream<Reading> =>
  source.items.pipe(
    Stream.map((items): Reading => ({ _tag: "Items", source: source.name, items })),
    Stream.catch((error): Stream.Stream<Reading> =>
      Stream.make({ _tag: "Failed", source: source.name, message: error.message }),
    ),
  );
