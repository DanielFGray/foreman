/**
 * What needs the operator among the hc terminals, from `hc events --json`.
 * Pure, apart from naming the `Waiting` service. It is the one copy of the rule
 * for what needs the operator, so a change to that meaning changes this file.
 *
 * A terminal's state is the program's own report (`status`). hc counts a
 * `turn` each time the status leaves `working`, and herdr-app keeps the last
 * turn the operator saw in the terminal's `herdr.seen` label. A `done` above
 * that turn finished while nobody looked; a seen one reads as `idle`, as it
 * does in herdr-app.
 */

import { Option, type Stream } from "effect";
import { CHECKUP_LABEL } from "foreman/fleet";
import { service } from "trellis";

export const SEEN_LABEL = "herdr.seen";

/** One terminal as `hc events` and `hc ls` report it, as far as attention reads it. */
export interface Terminal {
  readonly address: string;
  readonly name?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly turn?: number;
  readonly status?: string | { readonly state?: string; readonly msg?: string } | null;
  readonly status_ms?: number | null;
  readonly foreground?: unknown;
}

export type Known = ReadonlyMap<string, Terminal>;

/** Follows one line of `hc events --json`: the first line is a snapshot, later ones are events. */
export const fold = (known: Known, line: string): Known => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return known;
  }
  if (!isRecord(parsed)) return known;
  if (Array.isArray(parsed["terminals"])) {
    return new Map(
      parsed["terminals"].flatMap((record: unknown) =>
        isRecord(record) && typeof record["address"] === "string"
          ? [[record["address"], record as unknown as Terminal] as const]
          : [],
      ),
    );
  }
  const params = parsed["params"];
  if (parsed["method"] !== "event" || !isRecord(params)) return known;
  const address = params["terminal"];
  const type = params["type"];
  if (typeof address !== "string" || typeof type !== "string") return known;
  const data = isRecord(params["data"]) ? params["data"] : {};
  const next = new Map(known);
  if (type === "created") return next.set(address, { address, ...data });
  if (type === "removed" || type === "finished") {
    next.delete(address);
    return next;
  }
  const before = known.get(address);
  if (before === undefined) return known;
  return next.set(
    address,
    type === "foreground" ? { ...before, foreground: data } : { ...before, ...data },
  );
};

/** The urgent states, most urgent first. `error` ranks with `blocked`. */
export type Urgent = "blocked" | "done";

const reported = (terminal: Terminal): string => {
  const status = terminal.status;
  if (typeof status === "string") return status;
  return typeof status === "object" && status !== null && typeof status.state === "string"
    ? status.state
    : "";
};

/** The program's status message, or undefined when it reports none. */
const messageOf = (terminal: Terminal): string | undefined => {
  const status = terminal.status;
  const msg = typeof status === "object" && status !== null ? status.msg : undefined;
  return typeof msg === "string" && msg !== "" ? msg : undefined;
};

const seenTurn = (terminal: Terminal): number =>
  Number.parseInt(terminal.labels?.[SEEN_LABEL] ?? "0", 10) || 0;

/** The state to draw: the reported one, except that a `done` the operator has seen is `idle`. */
export const stateOf = (terminal: Terminal): string => {
  const state = reported(terminal);
  return state === "done" && (terminal.turn ?? 0) <= seenTurn(terminal) ? "idle" : state;
};

/** Blocked or in error, or finished a turn the operator has not seen. */
export const urgencyOf = (terminal: Terminal): Urgent | undefined => {
  const state = stateOf(terminal);
  if (state === "blocked" || state === "error") return "blocked";
  return state === "done" ? "done" : undefined;
};

/** What the operator sees a terminal as: its herdr-app name, else hc's, else its address. */
export const titleOf = (terminal: Terminal): string =>
  terminal.labels?.["where"] ?? terminal.name ?? terminal.address;

export interface Item {
  readonly address: string;
  readonly urgency: Urgent;
  /** Names this wait: a block by when it began, a done by its turn. A new wait of the same terminal has another. */
  readonly key: string;
  readonly title: string;
  /** When the status last changed, ms since the epoch. */
  readonly since: number;
  /**
   * The status message of a blocked or errored terminal: what its program
   * reports it waits on, such as a question with its options, a permission, or
   * an API error.
   */
  readonly question?: string;
  /** Set on foreman's morning checkup, which `needs-you` lists first while it is blocked. */
  readonly checkup?: true;
}

/**
 * The terminals that need the operator now, oldest first: the current list once
 * hc has said what runs, then each change. The `waiting` plugin provides it.
 */
export const Waiting = service<Stream.Stream<ReadonlyArray<Item>>>("foreman/Waiting");

const itemOf = (terminal: Terminal, urgency: Urgent): Item => {
  const question = urgency === "blocked" ? messageOf(terminal) : undefined;
  return {
    address: terminal.address,
    urgency,
    key:
      urgency === "blocked" ? `blocked@${terminal.status_ms ?? 0}` : `done@${terminal.turn ?? 0}`,
    title: titleOf(terminal),
    since: terminal.status_ms ?? 0,
    ...(question === undefined ? {} : { question }),
    ...(terminal.labels?.[CHECKUP_LABEL] === undefined ? {} : { checkup: true as const }),
  };
};

/** Every terminal that needs the operator, oldest first. */
export const queueOf = (known: Known): ReadonlyArray<Item> =>
  [...known.values()]
    .flatMap((terminal) => {
      const urgency = urgencyOf(terminal);
      return urgency === undefined ? [] : [itemOf(terminal, urgency)];
    })
    .sort((a, b) => a.since - b.since || a.address.localeCompare(b.address));

/**
 * What `noted` becomes after a reading, and which terminals to alert about.
 * `noted` maps each waiting terminal to its wait's key. It is none before the
 * first reading, which only sets the baseline so a restart does not ring for
 * what already waited. A terminal alerts once per wait, and again after it stops
 * needing the operator.
 */
export const arrivals = (
  noted: Option.Option<ReadonlyMap<string, string>>,
  waiting: ReadonlyArray<Item>,
): { readonly noted: ReadonlyMap<string, string>; readonly raised: ReadonlyArray<Item> } => ({
  noted: new Map(waiting.map((item) => [item.address, item.key])),
  raised: Option.match(noted, {
    onNone: () => [],
    onSome: (before) => waiting.filter((item) => before.get(item.address) !== item.key),
  }),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
