import { BunServices } from "@effect/platform-bun";
import usagesPlugin, { Usages } from "coding-plan-usage";
import {
  activeReport,
  type PlanState,
  type ProviderId,
  type Reading,
  type UsageReport,
  type UsageWindow,
} from "coding-plan-usage/reading";
import claudeReader from "coding-plan-usage/readers/claude";
import codexReader from "coding-plan-usage/readers/codex";
import cursorReader from "coding-plan-usage/readers/cursor";
import googleReader from "coding-plan-usage/readers/google";
import opencodeReader from "coding-plan-usage/readers/opencode";
import {
  Array,
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Ref,
  Result,
  Schema as S,
  Stream,
} from "effect";
import { Kernel, type Plugin } from "trellis";
import { accountName, spendsName, type Account, type Spends } from "./account.ts";
import type { PerRole } from "./agent-rung.ts";
import { latestClaudeStatus, statusDirectoryFor } from "./claude-status.ts";
import { publishedPath } from "./paths.ts";
import type { WallHold } from "./wall-hold.ts";

/**
 * How much of a provider's allowance is already spent.
 *
 * The allowance belongs to the **account**, not to the rung: two rungs naming
 * one model share one, and a rung on a provider with nothing left cannot be
 * dispatched to however much the ladder wants it. So this is keyed by provider
 * and the ladder is folded onto that set.
 *
 * Percent used rather than tokens or dollars remaining, because it is the only
 * number every provider agrees to state. A provider reports several windows —
 * a rolling hour, a week, a month — and any one of them at 100% stops the rung.
 */
/**
 * How long a current reading is waited for. The dispatcher reads every provider
 * in its tick, so a wait without end stops the whole fleet. It is a little
 * longer than a reader waits for its provider, so that the reader's own reason
 * arrives first.
 */
const READING_TIMEOUT = Duration.seconds(35);

/** How long a provider with no current reading is left alone before it is waited for again. */
const REFUSAL_BACKOFF = Duration.minutes(2);

/** How long a reading is used before the shared one is looked at again. */
const READING_TTL = Duration.minutes(1);

/** A published reading older than this is not used. */
export const USAGE_REFRESH_INTERVAL = Duration.minutes(5);

const READERS = [claudeReader, codexReader, cursorReader, googleReader, opencodeReader];

export class Quota extends Context.Service<Quota>()("Quota", {
  make: Effect.fnUntraced(function* (readers: ReadonlyArray<Plugin>) {
    const kernel = yield* Kernel;
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.forEach([usagesPlugin, ...readers], (plugin) => kernel.load(plugin), {
      discard: true,
    });
    const usages = kernel
      .service(Usages)
      .pipe(Stream.filterMap(Result.fromOption(() => undefined)), Stream.take(1));
    /** One wait for each provider, whatever number of its accounts and callers want it. */
    const states = yield* Cache.makeWith(
      (provider: ProviderId) =>
        currentState(Stream.flatMap(usages, ({ reading }) => reading(provider))),
      {
        capacity: PROVIDERS_AT_MOST,
        timeToLive: (exit) => (exit._tag === "Success" ? exit.value.ttl : Duration.zero),
      },
    );

    /** What the account `spends` names has left of its allowance. */
    const usage = Effect.fnUntraced(function* (spends: Spends) {
      const account = spendsName(spends);
      const source = usageSourceOf(spends);
      if (source._tag === "None") {
        return yield* new QuotaError({
          account,
          detail: source.detail,
          permanent: source.permanent,
        });
      }
      const fromStatusLine =
        source.probe === "claude"
          ? yield* claudeStatusUsage(account).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          : Option.none<Usage>();
      if (Option.isSome(fromStatusLine)) return fromStatusLine.value;
      const { state } = yield* Cache.get(states, PROVIDER_OF[source.probe]);
      return yield* usageOfState(account, source.probe, state, yield* Clock.currentTimeMillis);
    });

    return { usage } as const;
  }),
}) {
  static readonly Default = Quota.layerReaders(READERS);

  /** The quotas as these plugins read them, each on its own provider. */
  static layerReaders(readers: ReadonlyArray<Plugin>) {
    return Layer.effect(this, this.make(readers)).pipe(
      Layer.provide(Layer.merge(Kernel.layer, BunServices.layer)),
    );
  }
}

export interface Allowance {
  /** The window this allowance covers, in the provider's own words. */
  readonly window: string;
  readonly usedPercent: number;
  readonly resetsAt: Date | undefined;
  /** The window's length in minutes, where the provider states it; absent where it does not. */
  readonly minutes?: number | undefined;
}

export interface Usage {
  /** The name of the account read (`spendsName`). */
  readonly account: string;
  readonly plan: string | undefined;
  readonly allowances: ReadonlyArray<Allowance>;
}

const spentWindow = (allowance: Allowance): boolean => allowance.usedPercent >= 100;

/**
 * Whether this provider has room for another agent.
 *
 * Any window at its limit is the whole answer: the shortest one is what the
 * next request meets, and a monthly allowance spent does not become spendable
 * because the rolling hour is empty.
 */
export const exhausted = (usage: Pick<Usage, "allowances">): boolean =>
  usage.allowances.some(spentWindow);

/**
 * How far an account may run ahead of its clock before it is on break.
 *
 * A window is over pace when `usedPercent > max(elapsedPercent + marginPercent,
 * freeSharePercent)`. Both are percents of the window.
 */
export interface Pace {
  /** The share of a window an account may spend at once, before its clock is asked: the first burst is free. */
  readonly freeSharePercent: number;
  /** How many points above its clock an account may spend before it is over pace. */
  readonly marginPercent: number;
}

/** The pace of an account the operator has not configured. */
export const DEFAULT_PACE: Pace = { freeSharePercent: 10, marginPercent: 0 };

/** One window that holds its account on break, with the numbers that put it there. */
export interface BreakWindow {
  readonly window: string;
  readonly usedPercent: number;
  /** How much of the window's length has passed, 0 to 100. */
  readonly elapsedPercent: number;
  /** When the clock has caught up with the spend: `start + usedPercent × length`. */
  readonly until: Date;
}

/**
 * Whether a window is over pace, and until when.
 *
 * With `L` the window's length, `s = resetsAt - L` its start and `e` the
 * elapsed percent (clamped to 0..100), the window is over pace when
 * `usedPercent > max(e + margin, freeShare)` (`Pace`). Its break lasts until
 * the clock has caught up with the spend: `s + usedPercent × L`, whatever the
 * margin, so a margin only delays when a break starts. Nothing configures the
 * length of a break, so a burst sits out a short one and a fast week a long
 * one. A window with no known length or no reset time has no pace: unknown
 * room stays room.
 */
export const windowBreak = (
  allowance: Allowance,
  now: Date,
  pace: Pace,
): BreakWindow | undefined => {
  const { minutes, resetsAt, usedPercent } = allowance;
  if (minutes === undefined || minutes <= 0 || resetsAt === undefined) return undefined;
  const length = minutes * 60_000;
  const start = resetsAt.getTime() - length;
  const elapsedPercent = Math.min(100, Math.max(0, ((now.getTime() - start) / length) * 100));
  if (usedPercent <= Math.max(elapsedPercent + pace.marginPercent, pace.freeSharePercent)) {
    return undefined;
  }
  return {
    window: allowance.window,
    usedPercent,
    elapsedPercent,
    until: new Date(start + (usedPercent / 100) * length),
  };
};

/** An account whose spend is ahead of its clock: when it is back on pace, and the windows that say so. */
export interface Break {
  /** The latest end over the account's over-pace windows. */
  readonly until: Date;
  readonly windows: ReadonlyArray<BreakWindow>;
}

/** A previously read break remains active through an unreadable reading, until its own end. */
export const activeBreak = (onBreak: Break | undefined, now: Date): Break | undefined =>
  onBreak !== undefined && onBreak.until > now ? onBreak : undefined;

/**
 * The account's break at `now`, or nothing when every window is on pace. An
 * unreadable account has no windows, so this is never on break: a usage wall
 * holds it instead (`WallHold`, on the account's `holds`).
 */
export const breakOf = (usage: Usage, now: Date, pace: Pace): Break | undefined => {
  const windows = usage.allowances.flatMap((allowance) => windowBreak(allowance, now, pace) ?? []);
  if (windows.length === 0) return undefined;
  return {
    until: new Date(Math.max(...windows.map((over) => over.until.getTime()))),
    windows,
  };
};

/**
 * Whether the fleet has allowance to spare: at least one account it draws on
 * is neither spent nor ahead of its clock. Fallback starts only while this is
 * true; queued work still passes its own seat's gate.
 */
export const quotaSpare = (
  providers: ReadonlyArray<
    Pick<Usage, "allowances"> & {
      readonly onBreak: Break | undefined;
      readonly rungs?: ReadonlyArray<string>;
      readonly reviewers?: ReadonlyArray<string>;
      readonly holds?: ReadonlyArray<Pick<WallHold, "rungs" | "reviewers">>;
    }
  >,
): boolean =>
  providers.some(
    (provider) => !exhausted(provider) && provider.onBreak === undefined && !fullyHeld(provider),
  );

/**
 * Whether wall holds stop every seat the account supplies. An account whose
 * seats are all unmetered has no rungs of its own, so its seats are the ones
 * its holds name. A hold on part of the seats leaves the rest available.
 */
const fullyHeld = (provider: {
  readonly rungs?: ReadonlyArray<string>;
  readonly reviewers?: ReadonlyArray<string>;
  readonly holds?: ReadonlyArray<Pick<WallHold, "rungs" | "reviewers">>;
}): boolean => {
  const holds = provider.holds ?? [];
  if (holds.length === 0) return false;
  const heldRungs = new Set(holds.flatMap((hold) => hold.rungs));
  const heldReviewers = new Set(holds.flatMap((hold) => hold.reviewers));
  return (
    (provider.rungs ?? []).every((rung) => heldRungs.has(rung)) &&
    (provider.reviewers ?? []).every((reviewer) => heldReviewers.has(reviewer))
  );
};

/**
 * Every rung and every reviewer an account on break supplies, per role. An
 * author on this set starts no new work (`authorFor`); a reviewer on it is
 * only passed over while another reviewer can read (`reviewerFor`), because a
 * review finishes work already paid for.
 */
export const pacedSeats = (
  providers: ReadonlyArray<{
    readonly onBreak: Break | undefined;
    readonly rungs: ReadonlyArray<string>;
    readonly reviewers: ReadonlyArray<string>;
  }>,
): PerRole<ReadonlySet<string>> => {
  const hot = providers.filter((provider) => provider.onBreak !== undefined);
  return {
    author: new Set(hot.flatMap((provider) => provider.rungs)),
    review: new Set(hot.flatMap((provider) => provider.reviewers)),
  };
};

/**
 * Every rung and every reviewer a spent account stops paying for, per role.
 *
 * The one derivation of "unaffordable" in the tree. Both the gate that passes
 * a task over and the dispatch that picks its agent read this, so they cannot
 * come to different answers about the same reading.
 */
export const walledSeats = (
  providers: ReadonlyArray<
    Pick<Usage, "allowances"> & {
      readonly rungs: ReadonlyArray<string>;
      readonly reviewers: ReadonlyArray<string>;
      readonly holds?: ReadonlyArray<Pick<WallHold, "rungs" | "reviewers">>;
    }
  >,
): PerRole<ReadonlySet<string>> => {
  const spent = providers.filter(exhausted);
  // A wall hold stands in for an allowance the wall spent: the account has no
  // reading to show the spend, so the seats it stopped count as spent until it ends.
  const held = providers.flatMap((provider) => provider.holds ?? []);
  return {
    author: new Set([...spent.flatMap((p) => p.rungs), ...held.flatMap((h) => h.rungs)]),
    review: new Set([...spent.flatMap((p) => p.reviewers), ...held.flatMap((h) => h.reviewers)]),
  };
};

/** The allowance an account spends. A provider can state several, such as Google with one for each group of models. */
type ProbeName =
  | "claude"
  | "codex"
  | "go"
  | "cursor"
  | "antigravity-gemini"
  | "antigravity-claude-gpt";

/** Where an account's allowance is read: one of the probes, or nowhere and why. */
export type UsageSource =
  | { readonly _tag: "Probe"; readonly probe: ProbeName }
  | { readonly _tag: "None"; readonly detail: string; readonly permanent: boolean };

/**
 * The probe the account's own wallet answers. A subscription has paced
 * windows a signed-in client states; a key bills dollars and zen a balance,
 * which no endpoint foreman reads states, so those are unreadable for good:
 * no reading gates them, and a usage wall on one holds it (`wallHoldsOf`). A
 * login foreman could not read is unreadable too.
 */
export const usageSourceOf = (spends: Spends): UsageSource => {
  if (spends._tag === "Unread") {
    return { _tag: "None", detail: spends.reason, permanent: spends.permanent };
  }
  const probe = (name: ProbeName): UsageSource => ({ _tag: "Probe", probe: name });
  const none = (detail: string): UsageSource => ({ _tag: "None", detail, permanent: true });
  return Match.value<Account>(spends.account).pipe(
    Match.when({ vendor: "anthropic", login: "subscription" }, () => probe("claude")),
    Match.when({ vendor: "openai", login: "subscription" }, () => probe("codex")),
    Match.when({ vendor: "opencode", login: "go" }, () => probe("go")),
    Match.when({ vendor: "cursor" }, () => probe("cursor")),
    Match.when({ vendor: "google", login: "gemini" }, () => probe("antigravity-gemini")),
    Match.when({ vendor: "google", login: "claude-gpt" }, () => probe("antigravity-claude-gpt")),
    Match.when({ vendor: "opencode", login: "zen" }, () =>
      none("no zen usage endpoint — the pay-as-you-go balance is not exposed"),
    ),
    Match.when({ login: "key" }, () =>
      none("an API key bills dollars, and foreman reads no spend for it"),
    ),
    Match.orElse((account) => none(`no usage source foreman reads for ${accountName(account)}`)),
  );
};

/** The last spent window to reset, when every spent window has a known reset. */
export const freeAt = (usage: Pick<Usage, "allowances">): Date | undefined => {
  let latest: Date | undefined;
  for (const { resetsAt } of usage.allowances.filter(spentWindow)) {
    if (resetsAt === undefined) return undefined;
    if (latest === undefined || resetsAt > latest) latest = resetsAt;
  }
  return latest;
};

export class QuotaError extends S.TaggedError<QuotaError>()("QuotaError", {
  /** The name of the account whose reading failed. */
  account: S.String,
  detail: S.String,
  /**
   * The read cannot succeed until the operator changes something. A permanent
   * failure repeats on every poll, so it is carried to the dashboard and never
   * logged as a warning; a transient one (an outage, a changed reply shape) is
   * worth a line every time it happens.
   */
  permanent: S.Boolean,
}) {
  override get message() {
    return `${this.account}: ${this.detail}`;
  }
}

// ------------------------------------------------------- shared readings

const PROVIDER_OF = {
  claude: "claude",
  codex: "codex",
  go: "opencode",
  cursor: "cursor",
  "antigravity-gemini": "google",
  "antigravity-claude-gpt": "google",
} as const satisfies Record<ProbeName, ProviderId>;

const PROVIDERS_AT_MOST = Object.keys(PROVIDER_OF).length;

/**
 * What the provider's reader last found, once that is current: not being read
 * at this moment, and not yet due. Following the readings is what makes a due
 * one be read, by this program or by another on the machine.
 */
const currentState = Effect.fnUntraced(function* (readings: Stream.Stream<Reading>) {
  const newest = yield* Ref.make(Option.none<Reading>());
  return yield* readings.pipe(
    Stream.tap((reading) => Ref.set(newest, Option.some(reading))),
    // Readings that end, or that never start, are waited out like a slow one.
    Stream.concat(Stream.never),
    Stream.mapEffect((reading) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({ reading, left: reading.nextAt - now })),
    ),
    Stream.filter(({ reading, left }) => !reading.isReading && left > 0),
    Stream.map(({ reading, left }) => ({
      state: reading.state,
      ttl: Duration.min(Duration.millis(left), READING_TTL),
    })),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.timeout(READING_TIMEOUT),
    Effect.catch(() =>
      Effect.map(Ref.get(newest), (reading) => ({
        state: {
          _tag: "Failed",
          kind: "unreachable",
          reason: `no answer in ${Duration.format(READING_TIMEOUT)}`,
          last: Option.flatMap(reading, activeReport),
        } satisfies PlanState,
        ttl: REFUSAL_BACKOFF,
      })),
    ),
  );
});

/**
 * The account's usage in what its provider's reader found.
 *
 * A failed read is an unreadable account, whatever its last numbers were, with
 * one exception: an account that was spent stays spent until its reset, for no
 * outage gives it room.
 */
const usageOfState = (
  account: string,
  probe: ProbeName,
  state: PlanState,
  now: number,
): Effect.Effect<Usage, QuotaError> => {
  const refuse = (detail: string, permanent: boolean) =>
    Effect.fail(new QuotaError({ account, detail, permanent }));
  const read = (report: UsageReport) => {
    const allowances = allowancesOf(probe, report);
    return Array.isReadonlyArrayNonEmpty(allowances)
      ? Effect.succeed({ account, plan: Option.getOrUndefined(report.plan), allowances })
      : // An empty list would read as room.
        refuse("the reading has no windows for this account", false);
  };
  return Match.valueTags(state, {
    NotFound: () => refuse("no login found on this machine", true),
    SignedOut: ({ reason }) => refuse(reason, true),
    NoPlan: ({ free }) =>
      Option.match(free, {
        onNone: () => refuse("the account has no active plan", true),
        onSome: ({ report }) => read(report),
      }),
    Active: ({ report }) => read(report),
    Failed: ({ kind, reason, last }) => {
      const spent = Option.filter(last, ({ report }) => {
        const free = freeAt({ allowances: allowancesOf(probe, report) });
        return free !== undefined && free.getTime() > now;
      });
      return Option.match(spent, {
        onNone: () => refuse(reason, kind === "rejected" || kind === "expired"),
        onSome: ({ report }) => read(report),
      });
    },
  });
};

/** The windows of the report that stop this account, by the names foreman publishes. */
const allowancesOf = (probe: ProbeName, report: UsageReport): ReadonlyArray<Allowance> => {
  const named = (keys: ReadonlyArray<string>) =>
    report.windows.filter(({ key }) => keys.includes(key));
  const overage = (suffix: string) =>
    Option.toArray(report.overage).map(({ key, used, resetsAt }): Allowance => ({
      window: `${key} (${suffix})`,
      usedPercent: used,
      resetsAt: dateOf(resetsAt),
    }));
  return Match.value(probe).pipe(
    Match.when("claude", () => [
      // A model's own weekly window stops that model, not the account.
      ...named(["five_hour", "seven_day"]).map(allowanceOf),
      ...overage("credits"),
    ]),
    Match.when("codex", () =>
      report.windows.map(allowanceOf).map((one) => ({
        ...one,
        window: windowName(one.window, one.minutes),
      })),
    ),
    Match.when("cursor", () => {
      const split = named(["cursor_models", "other_models"]);
      // Stated without a length, so spending ahead of the cycle is no break.
      return [
        ...(split.length > 0 ? split : named(["included"])).map((window): Allowance => ({
          window: `${window.key} (cycle)`,
          usedPercent: window.used,
          resetsAt: dateOf(window.resetsAt),
        })),
        ...overage("cycle"),
      ];
    }),
    Match.when("antigravity-claude-gpt", () =>
      report.sections
        .filter(({ title }) => title === CLAUDE_GPT_GROUP)
        .flatMap(({ windows }) => windows.map(allowanceOf)),
    ),
    Match.whenOr("go", "antigravity-gemini", () => report.windows.map(allowanceOf)),
    Match.exhaustive,
  );
};

/** The name Antigravity gives the group of models that are not Google's. */
const CLAUDE_GPT_GROUP = "Claude and GPT models";

const allowanceOf = ({ key, used, resetsAt, length }: UsageWindow): Allowance => ({
  window: key,
  usedPercent: used,
  resetsAt: dateOf(resetsAt),
  minutes: Option.getOrUndefined(Option.map(length, (millis) => millis / 60_000)),
});

const dateOf = (at: Option.Option<number>): Date | undefined =>
  Option.getOrUndefined(Option.map(at, (millis) => new Date(millis)));

/**
 * codex names its windows by rank rather than by length, so the length is put
 * back: "primary" names no duration an operator can plan around, and the same
 * rank means a week on one plan and a day on another.
 */
export const windowName = (rank: string, durationMins: number | undefined): string =>
  durationMins === undefined
    ? rank
    : durationMins >= 10080
      ? `${rank} (${Math.round(durationMins / 10080)}w)`
      : durationMins >= 1440
        ? `${rank} (${Math.round(durationMins / 1440)}d)`
        : `${rank} (${Math.round(durationMins / 60)}h)`;

// --------------------------------------------------- claude's status line

const ClaudeLogin = S.fromJsonString(
  S.Struct({
    claudeAiOauth: S.Struct({ subscriptionType: S.OptionFromOptionalNullOr(S.String) }),
  }),
);

/**
 * What the status lines of foreman's own Claude agents said last, while that is
 * fresh. It costs no request, so it goes before the provider's reading.
 */
const claudeStatusUsage = Effect.fnUntraced(function* (account: string) {
  const status = Option.fromUndefinedOr(
    yield* latestClaudeStatus(statusDirectoryFor(publishedPath()), account),
  );
  if (Option.isNone(status)) return Option.none<Usage>();
  const fs = yield* FileSystem.FileSystem;
  const plan = yield* fs
    .readFileString(`${process.env["HOME"] ?? ""}/.claude/.credentials.json`)
    .pipe(
      Effect.flatMap(S.decodeUnknownEffect(ClaudeLogin)),
      Effect.map(({ claudeAiOauth }) => Option.getOrUndefined(claudeAiOauth.subscriptionType)),
      // The plan is only a name to show; the windows stand without it.
      Effect.orElseSucceed(() => undefined),
    );
  const { fiveHour, sevenDay } = status.value;
  const windows = [
    { window: "five_hour", minutes: 300, reading: fiveHour },
    { window: "seven_day", minutes: 10080, reading: sevenDay },
  ];
  return Option.some<Usage>({
    account,
    plan,
    allowances: windows.flatMap(({ window, minutes, reading }) =>
      reading === undefined
        ? []
        : [
            {
              window,
              minutes,
              usedPercent: reading.usedPercent,
              resetsAt: new Date(reading.resetsAt * 1000),
            },
          ],
    ),
  });
});
