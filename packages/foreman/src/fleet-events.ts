/**
 * The fleet's event feed (`docs/design/events.md`): what happened, as a list
 * a person reads from the newest down. Schemas, and the function that turns
 * the dispatcher's run and park records into events. It holds no clock and no
 * store, so the same records give the same events.
 */
import { Schema as S } from "effect";
import { isExit } from "tasks/endings";
import type { ParkRecord, RunRecord } from "tasks";

/** How many of the newest events a client gets when it connects. */
export const EVENT_REPLAY = 50;

export const EVENT_KINDS = [
  "dispatched",
  "returned",
  "landed",
  "parked",
  "decided",
  "wall",
] as const;

/** What an event is about: the task, its project, and the hc terminal of its live agent, if any. */
export const EventSubject = S.Struct({
  task: S.String,
  project: S.String,
  terminal: S.NullOr(S.String),
});

export const FleetEvent = S.Struct({
  /** Names the record the event comes from, so a client can tell a repeat from a new event. */
  id: S.String,
  /** ISO instant the record was written. */
  at: S.String,
  kind: S.Literals(EVENT_KINDS),
  subject: EventSubject,
  /** One line, no newline. */
  text: S.String,
});
export type FleetEvent = typeof FleetEvent.Type;

/**
 * The newest `limit` events of these records, oldest first.
 *
 * A run gives a `dispatched` event when it opened, and one when it closed:
 * `wall` when it ended on a usage wall; otherwise, for an exit it named,
 * `decided` (a review), `landed` (an author run foreman landed) or `returned`
 * (any other author run). A run that ended with no exit, other than a wall,
 * gives none: it is a failure the task's own run record shows. A park gives
 * `parked`. Landing writes no time of its own, so `landed` is stamped with the
 * run's close.
 */
export const fleetEventsOf = (
  runs: ReadonlyArray<RunRecord>,
  parks: ReadonlyArray<ParkRecord>,
  terminalOf: (task: string) => string | null,
  limit: number = EVENT_REPLAY,
): ReadonlyArray<FleetEvent> => {
  const subject = (task: string, project: string) => ({
    task,
    project,
    terminal: terminalOf(task),
  });
  const events: Array<FleetEvent> = [];
  for (const run of runs) {
    const who = run.rung._tag === "Some" ? run.rung.value : "operator";
    const at = run.node._tag === "Some" ? ` at ${run.node.value}` : "";
    const about = subject(run.task, run.project);
    // A hand run and an operator's verdict have no rung to dispatch.
    if (run.startedAt._tag === "Some" && run.rung._tag === "Some") {
      events.push({
        id: `run:${run.id}:dispatched`,
        at: run.startedAt.value.toISOString(),
        kind: "dispatched",
        subject: about,
        text: oneLine(`${run.task} dispatched to ${who}${at}`),
      });
    }
    if (run.closedAt._tag !== "Some" || run.ending._tag !== "Some") continue;
    const ending = run.ending.value;
    const closed = (kind: FleetEvent["kind"], text: string) =>
      events.push({
        id: `run:${run.id}:${kind}`,
        at: run.closedAt._tag === "Some" ? run.closedAt.value.toISOString() : "",
        kind,
        subject: about,
        text: oneLine(text),
      });
    if (ending === "walled") closed("wall", `${run.task}: ${who}${at} stopped on a usage wall`);
    else if (!isExit(ending)) continue;
    else if (run.work === "review") closed("decided", `${run.task}: ${who}${at} decided ${ending}`);
    else if (run.outcome._tag === "Some" && ["committed", "answered"].includes(run.outcome.value))
      closed("landed", `${run.task} landed from ${who}${at}`);
    else closed("returned", `${run.task}: ${who}${at} returned ${ending}`);
  }
  for (const park of parks) {
    events.push({
      id: `park:${park.task}:${park.at.toISOString()}`,
      at: park.at.toISOString(),
      kind: "parked",
      subject: subject(park.task, park.project),
      text: oneLine(`${park.task} needs you: ${park.reason}`),
    });
  }
  return events.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).slice(-limit);
};

const LINE_WIDTH = 200;

const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= LINE_WIDTH ? line : `${line.slice(0, LINE_WIDTH - 1)}…`;
};
