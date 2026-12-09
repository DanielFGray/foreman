/**
 * Which lines of `hc events --json` can change what the dispatcher reads.
 *
 * The roster is built from each terminal's existence, labels, foreground
 * process and the `state` of its status (`hc.ts` `Terminal`). An event that
 * leaves those as they were carries nothing a tick would read differently, and
 * hc sends many of them: an agent's status message and title change with every
 * tool call. Waking on those would tick the dispatcher for every keystroke on
 * the machine, so the parse remembers each terminal's last state and labels and
 * wakes only on a difference.
 */

/** What the last event said about one terminal, as far as the roster cares. */
export interface Remembered {
  readonly state: string | undefined;
  readonly labels: string | undefined;
}

/** What a stream of events has said so far, by terminal address. */
export type Known = ReadonlyMap<string, Remembered>;

export const NOTHING_KNOWN: Known = new Map();

/** Fact types that cannot be read as "unchanged": a terminal came, went, ran or moved. */
const ALWAYS = new Set(["created", "lost", "restarted", "keep", "foreground", "doc"]);

/** Fact types that carry nothing the roster reads. */
const NEVER = new Set(["title"]);

/**
 * herdr-app rewrites this label on every turn, with the rest of the label set.
 * It says what the operator has seen, which the roster does not read.
 */
const NOISY_LABELS = new Set(["herdr.seen"]);

/**
 * Reads one line of `hc events --json`: whether a tick should run, and what the
 * stream knows after it. A line that is not JSON, or has a shape this does not
 * know, wakes: a tick that finds nothing new costs one read, and a missed
 * change costs up to a safety poll.
 */
export const hcEventWake = (known: Known, line: string): readonly [Known, boolean] => {
  const text = line.trim();
  if (text === "") return [known, false];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [known, true];
  }
  if (!isRecord(parsed)) return [known, true];

  if (Array.isArray(parsed["terminals"])) return [snapshotOf(parsed["terminals"]), true];
  if (parsed["method"] === "heartbeat") return [known, false];
  const params = parsed["params"];
  if (parsed["method"] !== "event" || !isRecord(params)) return [known, true];

  const type = params["type"];
  const terminal = params["terminal"];
  const data = isRecord(params["data"]) ? params["data"] : {};
  if (typeof type !== "string" || typeof terminal !== "string") return [known, true];
  if (NEVER.has(type)) return [known, false];
  if (type === "removed" || type === "finished") {
    const next = new Map(known);
    next.delete(terminal);
    return [next, true];
  }
  if (ALWAYS.has(type)) return [known, true];

  const before = known.get(terminal);
  const after = afterEvent(before, type, data);
  if (after === undefined) return [known, true];
  const next = new Map(known).set(terminal, after);
  const changed =
    before === undefined || before.state !== after.state || before.labels !== after.labels;
  return [next, changed];
};

/** What a `status`, `turn` or `labels` event leaves of a terminal; undefined for any other type. */
const afterEvent = (
  before: Remembered | undefined,
  type: string,
  data: Record<string, unknown>,
): Remembered | undefined => {
  const state = before?.state;
  const labels = before?.labels;
  switch (type) {
    case "status":
      return { state: stateOf(data["status"]) ?? state, labels };
    case "turn":
      return { state: typeof data["state"] === "string" ? data["state"] : state, labels };
    case "labels":
      return { state, labels: signatureOf(data["labels"]) };
    default:
      return undefined;
  }
};

const snapshotOf = (terminals: ReadonlyArray<unknown>): Known =>
  new Map(
    terminals.flatMap((terminal) =>
      isRecord(terminal) && typeof terminal["address"] === "string"
        ? [
            [
              terminal["address"],
              { state: stateOf(terminal["status"]), labels: signatureOf(terminal["labels"]) },
            ] as const,
          ]
        : [],
    ),
  );

const stateOf = (status: unknown): string | undefined =>
  isRecord(status) && typeof status["state"] === "string" ? status["state"] : undefined;

/** A label set as text, without the labels that change without meaning. */
const signatureOf = (labels: unknown): string | undefined =>
  isRecord(labels)
    ? JSON.stringify(
        Object.entries(labels)
          .filter(([key]) => !NOISY_LABELS.has(key))
          .sort(([a], [b]) => a.localeCompare(b)),
      )
    : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
