/**
 * The fleet's event feed (`docs/design/events.md`): what happened, as a list
 * a person reads. The schemas the UI contract sends. Which event a pipeline
 * step makes is decided with its row (`feedOf` in `run-step.ts`), and
 * `Records` writes it in the row's transaction.
 */
import { Schema as S } from "effect";

/** How many of the newest events a client gets when it connects. */
export const EVENT_REPLAY = 50;

export const EVENT_KINDS = [
  "dispatched",
  "decided",
  "returned",
  "landed",
  "parked",
  "wall",
] as const;
export const EventKind = S.Literals(EVENT_KINDS);
export type EventKind = typeof EventKind.Type;

/** What an event is about: the task, its project, and the hc terminal of its live agent, if any. */
export const EventSubject = S.Struct({
  task: S.String,
  project: S.String,
  terminal: S.NullOr(S.String),
});

export const FleetEvent = S.Struct({
  /** The event's place in the log: a later event has a higher id. */
  id: S.Int,
  /** ISO instant the event was written. */
  at: S.String,
  kind: EventKind,
  subject: EventSubject,
  /** One line, no newline. */
  text: S.String,
});
export type FleetEvent = typeof FleetEvent.Type;

/** An event as a step decides it, before the store gives it an id and a time. */
export interface FeedLine {
  readonly kind: EventKind;
  readonly text: string;
}

const LINE_WIDTH = 200;

/** `text` on one line of at most `LINE_WIDTH` characters. */
export const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= LINE_WIDTH ? line : `${line.slice(0, LINE_WIDTH - 1)}…`;
};
