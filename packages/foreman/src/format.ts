import { DateTime, Duration } from "effect";
import { type Break, breakOf, exhausted, freeAt, type Pace, type Usage } from "./quota.ts";
import { accountView, type Spends } from "./account.ts";
import { usageWallLabel } from "./ladder.ts";
import type { WallHold } from "./wall-hold.ts";

/**
 * When a window's allowance resets, as "in 37m at 11:23 PM".
 *
 * Relative alone goes stale as a report sits on screen; absolute alone hides
 * the distance that decides whether the fleet is down for an hour or a week.
 * The date appears only when the reset is not today, because a reset a day
 * out is ambiguous without it while one this evening is not.
 */
export const resetsLabel = (at: Date, now: Date = new Date()): string => {
  const minutes = Math.max(1, Math.ceil((at.getTime() - now.getTime()) / 60000));
  return `in ${Duration.format(Duration.minutes(minutes))} at ${clockLabel(at, now)}`;
};

/** An instant in local time, "11:23 PM", with the date when it is not today. */
export const clockLabel = (at: Date, now: Date = new Date()): string => {
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  return DateTime.formatLocal(DateTime.makeUnsafe(at), {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
};

/** Why no author starts on an account: when the break ends and the windows that put it there. */
export const breakLabel = (onBreak: Break, now: Date = new Date()): string =>
  `on break until ${clockLabel(onBreak.until, now)}: ${onBreak.windows
    .map(
      (over) =>
        `${over.window} ${usedLabel(over.usedPercent)} used, ${usedLabel(over.elapsedPercent)} elapsed`,
    )
    .join(", ")}`;

/** Why a usage wall holds seats of an account with no readable quota: when it ends and what the wall said. */
export const holdLabel = (
  hold: Pick<WallHold, "scope" | "until" | "wall">,
  now: Date = new Date(),
): string =>
  `${usageWallLabel(hold.scope)} on break until ${clockLabel(hold.until, now)}: a usage wall said "${hold.wall}"`;

/**
 * How long something has been still, coarsely: "40m", "5h", "4d".
 *
 * A decision row is read to judge whether a claim is abandoned, and at that
 * scale the minutes of a four-day silence are noise.
 */
export const idleLabel = (since: Date, now: Date): string => {
  const minutes = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60000));
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
};

/**
 * A window's spent share as a whole percent, "28%".
 *
 * Providers report fractions — cursor derives its figure from a ratio — and a
 * column of fourteen-digit decimals is unreadable. Rounded down, because the
 * gate walls a window at 100: a display that rounds 99.6 up would show a spent
 * account the fleet is still dispatching to.
 */
export const usedLabel = (usedPercent: number): string => `${Math.floor(usedPercent)}%`;

/** One account's quota reading, read or unreadable. */
export type QuotaReading =
  | { readonly _tag: "usage"; readonly spends: Spends; readonly usage: Usage }
  | { readonly _tag: "unreadable"; readonly spends: Spends; readonly detail: string };

/**
 * The quota report as JSON, for scripts.
 *
 * The same facts the text command prints, with every reset as an absolute ISO
 * instant a script can wait on. There are no relative durations — a machine
 * reads the clock itself. `freeAt` is when the account next has room: the
 * answer for an exhausted account, null for one that is not.
 */
export const quotaJson = (
  readings: ReadonlyArray<QuotaReading>,
  rungsOf: (account: string) => ReadonlyArray<string>,
  paceOf: (account: string) => Pace,
  holds: ReadonlyArray<WallHold>,
): string =>
  JSON.stringify(
    {
      accounts: readings.map((reading) =>
        reading._tag === "usage"
          ? {
              ...accountFields(reading.spends),
              plan: reading.usage.plan ?? null,
              exhausted: exhausted(reading.usage),
              breakUntil:
                breakOf(
                  reading.usage,
                  new Date(),
                  paceOf(reading.usage.account),
                )?.until.toISOString() ?? null,
              rungs: rungsOf(reading.usage.account),
              freeAt: freeAt(reading.usage)?.toISOString() ?? null,
              allowances: reading.usage.allowances.map((allowance) => ({
                window: allowance.window,
                usedPercent: allowance.usedPercent,
                resetsAt: allowance.resetsAt?.toISOString() ?? null,
              })),
            }
          : {
              ...accountFields(reading.spends),
              unreadable: reading.detail,
              // One entry per scope a usage wall holds: `breakUntil` and the wall's text.
              holds: holds
                .filter((hold) => hold.account === accountView(reading.spends).name)
                .map((hold) => ({
                  scope: hold.scope._tag === "Account" ? "account" : "workspace",
                  breakUntil: hold.until.toISOString(),
                  wall: hold.wall,
                })),
            },
      ),
    },
    null,
    2,
  );

/** The account's name, vendor and login kind; why the login is unread lands in `unreadable`. */
const accountFields = (spends: Spends) => {
  const { name, vendor, login } = accountView(spends);
  return { account: name, vendor, login };
};
