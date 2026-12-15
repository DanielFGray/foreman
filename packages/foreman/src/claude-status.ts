import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Schema as S } from "effect";

export interface ClaudeStatusWindow {
  readonly usedPercent: number;
  readonly resetsAt: number;
}

export interface ClaudeStatusReading {
  readonly account: string;
  readonly sessionId: string;
  readonly changedAt: number;
  readonly fiveHour?: ClaudeStatusWindow;
  readonly sevenDay?: ClaudeStatusWindow;
}

const WindowInput = S.Struct({
  used_percentage: S.Finite.check(S.isBetween({ minimum: 0, maximum: 100 })),
  resets_at: S.Finite.check(S.isGreaterThan(0)),
});
const Payload = S.Struct({
  session_id: S.String,
  rate_limits: S.optional(
    S.Struct({ five_hour: S.optional(WindowInput), seven_day: S.optional(WindowInput) }),
  ),
});
const StoredWindow = S.Struct({ usedPercent: S.Finite, resetsAt: S.Finite });
const StoredReading = S.Struct({
  account: S.String,
  sessionId: S.String,
  changedAt: S.Finite,
  fiveHour: S.optional(StoredWindow),
  sevenDay: S.optional(StoredWindow),
});

/** Record a changed status-line reading with Effect's clock and file-system services. */
export const recordClaudeStatus = Effect.fn("recordClaudeStatus")(function* (
  directory: string,
  account: string,
  payload: unknown,
  at?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = at ?? (yield* Clock.currentTimeMillis);
  const reading = statusReading(account, payload, now);
  if (reading === undefined) return;
  const path = statusPath(directory, account, reading.sessionId);
  const previous = yield* readReading(fs, path);
  if (sameWindows(previous, reading)) return;
  yield* fs.makeDirectory(directory, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  yield* fs.writeFileString(temporary, JSON.stringify(reading), { mode: 0o600 });
  yield* fs.rename(temporary, path);
});

/** Find the newest changed status line while its record and reset windows are fresh. */
export const latestClaudeStatus = Effect.fn("latestClaudeStatus")(function* (
  directory: string,
  account: string,
  maxAge = 5 * 60_000,
  at?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = at ?? (yield* Clock.currentTimeMillis);
  const files = yield* fs.readDirectory(directory).pipe(Effect.catch(() => Effect.succeed([])));
  const prefix = `${encodeURIComponent(account)}.`;
  const paths = files
    .filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
    .map((file) => join(directory, file));
  const readings = yield* Effect.forEach(paths, (path) => readReading(fs, path), {
    concurrency: "unbounded",
  });
  const newest = readings
    .filter(
      (reading): reading is ClaudeStatusReading =>
        reading !== undefined &&
        reading.account === account &&
        now >= reading.changedAt &&
        now - reading.changedAt <= maxAge,
    )
    .sort((a, b) => b.changedAt - a.changedAt)[0];
  if (newest === undefined) return undefined;
  const fiveHour = liveWindow(newest.fiveHour, now);
  const sevenDay = liveWindow(newest.sevenDay, now);
  if (fiveHour === undefined && sevenDay === undefined) return undefined;
  return { ...newest, fiveHour, sevenDay };
});

export const statusDirectoryFor = (statePath: string): string =>
  join(dirname(statePath), "claude-status");

export const statePathFromEnvironment = (env: NodeJS.ProcessEnv): string => {
  const home = env["HOME"] ?? ".";
  return resolve(
    env["FOREMAN_STATE"] ??
      join(env["XDG_STATE_HOME"] ?? join(home, ".local", "state"), "foreman", "state.json"),
  );
};

const statusReading = (
  account: string,
  payload: unknown,
  now: number,
): ClaudeStatusReading | undefined => {
  const input = S.decodeUnknownOption(Payload)(payload);
  if (Option.isNone(input) || input.value.session_id === "") return undefined;
  const fiveHour = statusWindow(input.value.rate_limits?.five_hour, now);
  const sevenDay = statusWindow(input.value.rate_limits?.seven_day, now);
  if (fiveHour === undefined && sevenDay === undefined) return undefined;
  return {
    account,
    sessionId: input.value.session_id,
    changedAt: now,
    ...(fiveHour === undefined ? {} : { fiveHour }),
    ...(sevenDay === undefined ? {} : { sevenDay }),
  };
};

const statusWindow = (
  window: { readonly used_percentage: number; readonly resets_at: number } | undefined,
  now: number,
): ClaudeStatusWindow | undefined =>
  window !== undefined && window.resets_at * 1000 > now
    ? { usedPercent: window.used_percentage, resetsAt: window.resets_at }
    : undefined;

const liveWindow = (window: ClaudeStatusWindow | undefined, now: number) =>
  window !== undefined && window.resetsAt * 1000 > now ? window : undefined;

const statusPath = (directory: string, account: string, sessionId: string) =>
  join(directory, `${encodeURIComponent(account)}.${encodeURIComponent(sessionId)}.json`);

const readReading = (
  fs: FileSystem.FileSystem,
  path: string,
): Effect.Effect<ClaudeStatusReading | undefined> =>
  fs
    .readFileString(path)
    .pipe(
      Effect.flatMap(S.decodeUnknownEffect(S.fromJsonString(StoredReading))),
      Effect.asSome,
      Effect.orElseSucceed(Option.none),
      Effect.map(Option.getOrUndefined),
    );

const sameWindows = (previous: ClaudeStatusReading | undefined, next: ClaudeStatusReading) =>
  previous !== undefined &&
  previous.account === next.account &&
  JSON.stringify(previous.fiveHour) === JSON.stringify(next.fiveHour) &&
  JSON.stringify(previous.sevenDay) === JSON.stringify(next.sevenDay);
