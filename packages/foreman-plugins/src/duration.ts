/** How long a task has been in its step, as the HUD says it. */
import { DateTime, Option } from "effect";

/** How long since `startedAt` (an ISO instant), as the card says it: `45s`, `12m`, `3h 5m`, `2d 4h`. */
export const elapsedText = (startedAt: string | null, now: number): string =>
  Option.fromNullishOr(startedAt).pipe(
    Option.flatMap((instant) => DateTime.make(instant)),
    Option.match({
      onNone: () => "not started",
      onSome: (started) => durationText(now - DateTime.toEpochMillis(started)),
    }),
  );

/** A span of `ms` milliseconds as the HUD says it: `45s`, `12m`, `3h 5m`, `2d 4h`. */
export const durationText = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (seconds < 60) return `${seconds}s`;
  if (minutes < 60) return `${minutes}m`;
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
};
