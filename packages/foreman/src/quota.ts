import {
  accountName,
  spendsName,
  type Account,
  type AntigravityGroup,
  type Spends,
} from "./account.ts";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BunServices } from "@effect/platform-bun";
import type { PerRole } from "./agent-rung.ts";
import type { WallHold } from "./wall-hold.ts";
import { opencodeDatabase, readOpencodeCredentials, usageToken } from "./opencode-credentials.ts";
import { latestClaudeStatus, statusDirectoryFor } from "./claude-status.ts";
import { publishedPath } from "./paths.ts";
import {
  Cache,
  Clock,
  Data,
  Context,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Result,
  Schema as S,
  Stream,
} from "effect";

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
 * How long one provider's reading may take. The dispatcher reads every
 * provider in its tick, so a probe that never answers stops the whole fleet:
 * `codex app-server` can wait forever for a reply after the host wakes from sleep.
 */
const PROBE_TIMEOUT = Duration.seconds(30);

/** How long a provider that failed its reading is left alone before it is asked again. */
const REFUSAL_BACKOFF = Duration.minutes(2);

/** A successful allowance changes too slowly to probe on every dispatcher wake. */
export const USAGE_REFRESH_INTERVAL = Duration.minutes(5);

export class Quota extends Context.Service<Quota>()("Quota", {
  make: Effect.gen(function* () {
    const [go, codex, claude, cursor, antigravity] = yield* Effect.all([
      goProbe,
      codexProbe,
      claudeProbe,
      cursorProbe,
      antigravityProbe,
    ]);

    const probes = {
      claude,
      codex,
      go,
      cursor,
      "antigravity-gemini": antigravity("gemini"),
      "antigravity-claude-gpt": antigravity("claude-gpt"),
    } as const;
    /** What the account `spends` names has left of its allowance. */
    const cache = yield* makeUsageCache((probeName, account) =>
      boundedUsage(account, probes[probeName](account)),
    );
    const cached = cachedFor(cache);
    const usage = (spends: Spends): Effect.Effect<Usage, QuotaError> => {
      const source = usageSourceOf(spends);
      return source._tag === "Probe" && source.probe === "claude"
        ? claude(spendsName(spends))
        : cached(spends);
    };

    return { usage } as const;
  }),
}) {
  static readonly Default = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)),
  );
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

/** Where an account's allowance is read: one of the probes, or nowhere and why. */
export type UsageSource =
  | {
      readonly _tag: "Probe";
      readonly probe:
        | "claude"
        | "codex"
        | "go"
        | "cursor"
        | "antigravity-gemini"
        | "antigravity-claude-gpt";
    }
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
  const probe = (
    name: "claude" | "codex" | "go" | "cursor" | "antigravity-gemini" | "antigravity-claude-gpt",
  ): UsageSource => ({
    _tag: "Probe",
    probe: name,
  });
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

/**
 * `probe` with a time limit. A probe that runs out of time is interrupted,
 * which kills any process it started, and fails as a transient `QuotaError`,
 * so the provider counts as unreadable until the next tick reads it again.
 */
export const boundedBy =
  <R>(limit: Duration.Duration, probe: (spends: Spends) => Effect.Effect<Usage, QuotaError, R>) =>
  (spends: Spends): Effect.Effect<Usage, QuotaError, R> =>
    probe(spends).pipe(
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () =>
          Effect.fail(
            new QuotaError({
              account: spendsName(spends),
              detail: `no answer in ${Duration.format(limit)}`,
              permanent: false,
            }),
          ),
      }),
    );

const boundedUsage = (
  account: string,
  probe: Effect.Effect<Usage, QuotaError>,
): Effect.Effect<Usage, QuotaError> =>
  probe.pipe(
    Effect.timeoutOrElse({
      duration: PROBE_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new QuotaError({
            account,
            detail: `no answer in ${Duration.format(PROBE_TIMEOUT)}`,
            permanent: false,
          }),
        ),
    }),
  );

/** A quota probe's cache key is its account and usage source. */
type ProbeName = Extract<UsageSource, { readonly _tag: "Probe" }>["probe"];
class ProbeKey extends Data.Class<{ readonly probe: ProbeName; readonly account: string }> {}
interface CachedUsage {
  readonly usage: Usage;
  readonly ttl: Duration.Duration;
}

export const makeUsageCache = (
  probe: (name: ProbeName, account: string) => Effect.Effect<Usage, QuotaError>,
) =>
  Cache.makeWith<ProbeKey, CachedUsage, QuotaError>(
    (key) =>
      Effect.gen(function* () {
        const usage = yield* probe(key.probe, key.account);
        const now = yield* Clock.currentTimeMillis;
        const reset = freeAt(usage)?.getTime();
        return {
          usage,
          ttl: exhausted(usage)
            ? Duration.millis(Math.max(0, (reset ?? now) - now))
            : USAGE_REFRESH_INTERVAL,
        };
      }),
    {
      capacity: 128,
      timeToLive: (exit) => (Exit.isFailure(exit) ? REFUSAL_BACKOFF : exit.value.ttl),
    },
  );

/** Effect Cache shares reads and expires healthy, spent, and refused readings at their deadlines. */
export const cachedFor =
  (cache: Cache.Cache<ProbeKey, CachedUsage, QuotaError>) =>
  (spends: Spends): Effect.Effect<Usage, QuotaError> => {
    const source = usageSourceOf(spends);
    return source._tag === "None"
      ? Effect.fail(
          new QuotaError({
            account: spendsName(spends),
            detail: source.detail,
            permanent: source.permanent,
          }),
        )
      : Cache.get(cache, new ProbeKey({ probe: source.probe, account: spendsName(spends) })).pipe(
          Effect.map(({ usage }) => usage),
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

// ------------------------------------------------------------- opencode go

const GoAllowance = S.Struct({
  status: S.String,
  percent: S.Number,
  resetsAt: S.DateFromString,
});

const GoUsage = S.Struct({
  usage: S.Record(S.String, GoAllowance),
});

const GoRefusal = S.Struct({ error: S.Struct({ message: S.String }) });

/**
 * The instant the monthly window opened: one billing month before `resetsAt`.
 *
 * opencode's Go page states that the monthly allowance resets every month of
 * the billing cycle, and the endpoint states only the next reset. A calendar
 * month is not a fixed number of minutes, so the duration comes from that pair:
 * the same day and time one month earlier, clamped to the shorter month's last
 * day. Nothing else states the cycle's start.
 */
const billingMonthStart = (resetsAt: Date): Date => {
  const year = resetsAt.getUTCFullYear();
  const month = resetsAt.getUTCMonth();
  const day = resetsAt.getUTCDate();
  const lastDayOfPrevious = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month - 1,
      Math.min(day, lastDayOfPrevious),
      resetsAt.getUTCHours(),
      resetsAt.getUTCMinutes(),
      resetsAt.getUTCSeconds(),
      resetsAt.getUTCMilliseconds(),
    ),
  );
};

/**
 * The length of a Go window, as opencode's Go page states it.
 *
 * The usage endpoint answers `{ status, percent, resetsAt }` and no duration,
 * so the plan's own page is the source: the rolling limit is five hours, the
 * weekly limit resets on Monday at 00:00 UTC, and the monthly allowance resets
 * every month of the billing cycle. A window the endpoint adds without a length
 * stated here stays unpaced, so unknown room stays room.
 */
const goWindowMinutes = (window: string, resetsAt: Date): number | undefined => {
  if (window === "rolling") return 5 * 60;
  if (window === "weekly") return 7 * 24 * 60;
  if (window === "monthly") {
    return (resetsAt.getTime() - billingMonthStart(resetsAt).getTime()) / 60_000;
  }
  return undefined;
};

/** Reads the Go usage reply into allowances, each carrying the window's stated length. */
export const goUsageFrom = (account: string, body: unknown): Effect.Effect<Usage, S.SchemaError> =>
  Effect.gen(function* () {
    const decoded = yield* S.decodeUnknownEffect(GoUsage)(body);
    return {
      account,
      plan: undefined,
      allowances: Object.entries(decoded.usage).map(([window, allowance]) => ({
        window,
        usedPercent: allowance.percent,
        resetsAt: allowance.resetsAt,
        minutes: goWindowMinutes(window, allowance.resetsAt),
      })),
    } satisfies Usage;
  });

/**
 * Go states a subscription's usage on the host that serves its models.
 *
 * One GET answers every window. The endpoint accepts any key of the account —
 * the allowance is the account's, not the key's — which is how a zen key could
 * be read as go and the two conflated. Zen has no usage endpoint of its own:
 * its quota is a pay-as-you-go balance that nothing on the public host answers
 * for, so the `opencode` account is carried to the dashboard as unreadable
 * rather than read as go.
 */
const goProbe = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  return (account: string): Effect.Effect<Usage, QuotaError> =>
    Effect.gen(function* () {
      const key = yield* usageTokenFor(account);
      const response = yield* client.execute(
        HttpClientRequest.get("https://opencode.ai/zen/go/v1/usage").pipe(
          HttpClientRequest.bearerToken(key),
        ),
      );
      // opencode does not renew an expired API key on sign-in, so the error
      // body's own message is the instruction worth showing.
      if (response.status === 401) {
        const body = yield* response.json.pipe(
          Effect.flatMap(S.decodeUnknownEffect(GoRefusal)),
          Effect.option,
        );
        return yield* new QuotaError({
          account,
          detail: Option.match(body, {
            onNone: () =>
              `${account} refused opencode's credential — sign in again with opencode auth login`,
            onSome: (refusal) => refusal.error.message,
          }),
          permanent: true,
        });
      }
      return yield* goUsageFrom(account, yield* response.json);
    }).pipe(Effect.mapError((cause) => asQuotaError(account, cause)));
});

/**
 * The token opencode already holds, read where opencode keeps it.
 *
 * Foreman must not hold a second copy: a credential written into foreman's own
 * config is one more place for it to go stale, and the harness whose token it
 * is renews it. The environment wins where it is set, because that is how the
 * operator overrides the stored one for a single run.
 */
const usageTokenFor = (account: string): Effect.Effect<string, QuotaError> =>
  Effect.gen(function* () {
    const configured = process.env["OPENCODE_API_KEY"];
    if (configured !== undefined && configured.length > 0) return configured;
    const credentials = yield* readOpencodeCredentials(opencodeDatabase(process.env["HOME"] ?? ""));
    const found = usageToken(credentials, GO_CONNECTION, Date.now());
    if ("token" in found) return found.token;
    return yield* new QuotaError({ account, detail: found.refused, permanent: true });
  }).pipe(Effect.mapError((cause) => asQuotaError(account, cause)));

/** The id opencode keeps the go plan's connection under. */
const GO_CONNECTION = "opencode-go";

// -------------------------------------------------------------- openai (codex)

const RateLimitWindow = S.Struct({
  usedPercent: S.Number,
  resetsAt: S.optional(S.NullOr(S.Number)),
  windowDurationMins: S.optional(S.NullOr(S.Number)),
});

const RateLimitsReply = S.Struct({
  id: S.Number,
  result: S.Struct({
    rateLimits: S.Struct({
      planType: S.optional(S.NullOr(S.String)),
      primary: S.optional(S.NullOr(RateLimitWindow)),
      secondary: S.optional(S.NullOr(RateLimitWindow)),
    }),
  }),
});

const LIMITS_ID = 2;

const REQUESTS: ReadonlyArray<unknown> = [
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "foreman", title: null, version: "0.1.0" }, capabilities: null },
  },
  { jsonrpc: "2.0", method: "initialized", params: {} },
  { jsonrpc: "2.0", id: LIMITS_ID, method: "account/rateLimits/read" },
];

/**
 * OpenAI states a ChatGPT plan's remaining allowance only to a signed-in
 * client, and `codex app-server` is that client.
 *
 * There is no endpoint to call instead: chatgpt.com refuses a plain request for
 * the same numbers. The app server is JSON-RPC over stdio, and it answers from
 * the login in `~/.codex`, which is the account opencode's own oauth holds — so
 * asking codex is asking about the allowance an `openai/*` rung will spend.
 *
 * The process is killed rather than closed. It answers asynchronously and reads
 * EOF on stdin as a shutdown, so closing the pipe after writing loses the reply;
 * stdin stays open behind the requests and the scope's teardown ends it once the
 * reply has arrived.
 */
const codexProbe = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return (provider: string): Effect.Effect<Usage, QuotaError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const process = yield* spawner.spawn(
          ChildProcess.make("codex", ["app-server"], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          }),
        );
        yield* Stream.fromIterable(REQUESTS).pipe(
          Stream.map((request) => `${JSON.stringify(request)}\n`),
          Stream.encodeText,
          Stream.concat(Stream.never),
          Stream.run(process.stdin),
          Effect.forkScoped,
        );

        const reply = yield* Stream.decodeText(process.stdout).pipe(
          Stream.splitLines,
          Stream.filterMap((line) =>
            Result.fromOption(
              S.decodeUnknownOption(S.fromJsonString(RateLimitsReply))(line).pipe(
                Option.filter((message) => message.id === LIMITS_ID),
              ),
              () => line,
            ),
          ),
          Stream.take(1),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );

        const limits = reply.result.rateLimits;
        return {
          account: provider,
          plan: limits.planType ?? undefined,
          allowances: [
            ["primary", limits.primary] as const,
            ["secondary", limits.secondary] as const,
          ].flatMap(([window, limit]) =>
            limit === undefined || limit === null
              ? []
              : [
                  {
                    window: windowName(window, limit.windowDurationMins ?? undefined),
                    minutes: limit.windowDurationMins ?? undefined,
                    usedPercent: limit.usedPercent,
                    resetsAt:
                      limit.resetsAt === undefined || limit.resetsAt === null
                        ? undefined
                        : new Date(limit.resetsAt * 1000),
                  },
                ],
          ),
        } satisfies Usage;
      }),
    ).pipe(Effect.mapError((cause) => asQuotaError(provider, cause)));
});

// ----------------------------------------------------------- claude (anthropic)

const ClaudeOAuth = S.Struct({
  claudeAiOauth: S.Struct({
    accessToken: S.String,
    subscriptionType: S.optional(S.NullOr(S.String)),
  }),
});

const ClaudeWindow = S.Struct({
  utilization: S.optional(S.NullOr(S.Number)),
  resets_at: S.optional(S.NullOr(S.String)),
});

const ClaudeUsage = S.Struct({
  five_hour: S.optional(S.NullOr(ClaudeWindow)),
  seven_day: S.optional(S.NullOr(ClaudeWindow)),
  extra_usage: S.optional(S.NullOr(ClaudeWindow)),
});

const claudeAllowance = (
  window: string,
  minutes: number | undefined,
  limit: S.Schema.Type<typeof ClaudeWindow> | null | undefined,
): ReadonlyArray<Allowance> =>
  limit === undefined || limit === null || typeof limit.utilization !== "number"
    ? []
    : [
        {
          window,
          minutes,
          usedPercent: limit.utilization,
          resetsAt:
            limit.resets_at === undefined || limit.resets_at === null
              ? undefined
              : new Date(limit.resets_at),
        },
      ];

/**
 * Reads the usage endpoint's answer. Every field of the reply is optional, so
 * an error body or a reshaped reply decodes cleanly with no windows in it; an
 * empty list would then read as room, so a reply that carries no window is a
 * transient failure instead.
 */
export const claudeUsageFrom = (
  provider: string,
  plan: string | undefined,
  status: number,
  body: unknown,
): Effect.Effect<Usage, QuotaError | S.SchemaError> =>
  Effect.gen(function* () {
    if (status === 401) {
      return yield* new QuotaError({
        account: provider,
        detail: "claude oauth token expired — run claude once to refresh it",
        permanent: true,
      });
    }
    if (status < 200 || status >= 300) {
      return yield* new QuotaError({
        account: provider,
        detail: `the usage endpoint answered ${status}`,
        permanent: false,
      });
    }
    const usage = yield* S.decodeUnknownEffect(ClaudeUsage)(body);
    const allowances = [
      claudeAllowance("five_hour", 300, usage.five_hour),
      claudeAllowance("seven_day", 10080, usage.seven_day),
      claudeAllowance("extra_usage (credits)", undefined, usage.extra_usage),
    ].flat();
    if (allowances.length === 0) {
      return yield* new QuotaError({
        account: provider,
        detail: "the usage endpoint answered with no windows",
        permanent: false,
      });
    }
    return { account: provider, plan, allowances } satisfies Usage;
  });

/**
 * Claude states a plan's remaining allowance only to a signed-in client, and
 * the signed-in client is `claude` itself.
 *
 * `GET https://api.anthropic.com/api/oauth/usage` answers the five-hour and seven-day
 * windows plus the spend-based `extra_usage` credits in one call, using the
 * OAuth access token claude keeps in `~/.claude/.credentials.json` — the same
 * token and endpoint the binary's own fetch reads. The endpoint sits behind a
 * Cloudflare TLS-fingerprint check that curl fails but Bun passes, which is
 * why this runs in-process. A token past its expiry answers 401; claude
 * refreshes it on its own runs, so the fix is to run claude, not for foreman
 * to hold a second credential.
 */
const claudeProbe = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const fallbackCache = yield* makeUsageCache((_, account) =>
    boundedUsage(account, claudeEndpointUsage(client, fs, account)),
  );

  return (provider: string): Effect.Effect<Usage, QuotaError> =>
    Effect.gen(function* () {
      const home = process.env["HOME"] ?? "";
      const plan = yield* fs.readFileString(`${home}/.claude/.credentials.json`).pipe(
        Effect.flatMap(S.decodeUnknownEffect(S.fromJsonString(ClaudeOAuth))),
        Effect.map((decoded) => decoded.claudeAiOauth.subscriptionType ?? undefined),
        Effect.orElseSucceed(() => undefined),
      );
      const status = yield* latestClaudeStatus(statusDirectoryFor(publishedPath()), provider).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      if (status !== undefined) {
        return {
          account: provider,
          plan,
          allowances: [
            ...(status.fiveHour === undefined
              ? []
              : [
                  {
                    window: "five_hour",
                    minutes: 300,
                    usedPercent: status.fiveHour.usedPercent,
                    resetsAt: new Date(status.fiveHour.resetsAt * 1000),
                  },
                ]),
            ...(status.sevenDay === undefined
              ? []
              : [
                  {
                    window: "seven_day",
                    minutes: 10080,
                    usedPercent: status.sevenDay.usedPercent,
                    resetsAt: new Date(status.sevenDay.resetsAt * 1000),
                  },
                ]),
          ],
        } satisfies Usage;
      }
      return yield* Cache.get(
        fallbackCache,
        new ProbeKey({ probe: "claude", account: provider }),
      ).pipe(Effect.map(({ usage }) => usage));
    }).pipe(Effect.mapError((cause) => asQuotaError(provider, cause)));
});

const claudeEndpointUsage = (
  client: HttpClient.HttpClient,
  fs: FileSystem.FileSystem,
  provider: string,
): Effect.Effect<Usage, QuotaError> =>
  Effect.gen(function* () {
    const home = process.env["HOME"] ?? "";
    const decoded = yield* S.decodeUnknownEffect(ClaudeOAuth)(
      JSON.parse(yield* fs.readFileString(`${home}/.claude/.credentials.json`)),
    );
    const response = yield* client.execute(
      HttpClientRequest.get("https://api.anthropic.com/api/oauth/usage").pipe(
        HttpClientRequest.bearerToken(decoded.claudeAiOauth.accessToken),
        HttpClientRequest.setHeader("anthropic-beta", "oauth-2025-04-20"),
        HttpClientRequest.setHeader("User-Agent", "claude-cli/2.1.0 (external, cli)"),
      ),
    );
    return yield* claudeUsageFrom(
      provider,
      decoded.claudeAiOauth.subscriptionType ?? undefined,
      response.status,
      yield* response.json,
    );
  }).pipe(Effect.mapError((cause) => asQuotaError(provider, cause)));

/**
 * codex names its windows by rank rather than by length, so the length is put
 * back: "primary" names no duration an operator can plan around, and the same
 * rank means a week on one plan and a day on another.
 */

// ----------------------------------------------------------- cursor
/**
 * Cursor states a personal plan's usage on its dashboard host, read with the
 * session cookie its login leaves in `~/.config/cursor/auth.json`.
 *
 * `https://cursor.com/api/usage-summary` answers the billing cycle, the model
 * family splits (`auto` vs `api`) and the on-demand meter in one call. The
 * JWT's `sub` names the user for the session cookie.
 */
const cursorProbe = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;

  const userIdOf = (token: string): string | undefined => {
    try {
      const parts = token.split(".");
      if (parts.length !== 3 || parts[1] === undefined) return undefined;
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown;
      if (typeof payload !== "object" || payload === null) return undefined;
      const sub = (payload as Record<string, unknown>).sub;
      if (typeof sub !== "string") return undefined;
      const pieces = sub.split("|");
      const userId = pieces.length > 1 ? pieces[1] : sub;
      return userId !== undefined && userId.length > 0 ? userId : undefined;
    } catch {
      return undefined;
    }
  };

  const allowanceOf = (
    window: string,
    usedPercent: number,
    resetsAt: Date | undefined,
  ): Allowance => ({
    window,
    usedPercent,
    resetsAt,
  });

  return (provider: string): Effect.Effect<Usage, QuotaError> =>
    Effect.gen(function* () {
      const home = process.env["HOME"] ?? "";
      const file = `${home}/.config/cursor/auth.json`;
      const raw = yield* fs.readFileString(file);
      let decoded: { accessToken?: string };
      try {
        decoded = JSON.parse(raw) as { accessToken?: string };
      } catch {
        return yield* new QuotaError({
          account: provider,
          detail: "cursor auth.json is not JSON",
          permanent: true,
        });
      }
      const token = decoded.accessToken;
      if (token === undefined || token.length === 0) {
        return yield* new QuotaError({
          account: provider,
          detail: `no access token in ${file}`,
          permanent: true,
        });
      }
      const userId = userIdOf(token);
      if (userId === undefined) {
        return yield* new QuotaError({
          account: provider,
          detail: "cursor token names no user",
          permanent: true,
        });
      }

      const cookie = encodeURIComponent(`${userId}::${token}`);
      const response = yield* client.execute(
        HttpClientRequest.get("https://cursor.com/api/usage-summary").pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.setHeader("Cookie", `WorkosCursorSessionToken=${cookie}`),
        ),
      );
      if (response.status === 401 || response.status === 403) {
        return yield* new QuotaError({
          account: provider,
          detail: "cursor session expired — run `cursor-agent login` to refresh it",
          permanent: true,
        });
      }
      const body = (yield* response.json) as Record<string, unknown>;
      const individual = body.individualUsage;
      if (typeof individual !== "object" || individual === null) {
        return yield* new QuotaError({
          account: provider,
          detail: "cursor usage response had no individualUsage",
          permanent: false,
        });
      }
      const plan = (individual as Record<string, unknown>).plan;
      if (typeof plan !== "object" || plan === null) {
        return yield* new QuotaError({
          account: provider,
          detail: "cursor usage response had no plan bucket",
          permanent: false,
        });
      }
      const planRecord = plan as Record<string, unknown>;
      const billingCycleEnd =
        typeof body.billingCycleEnd === "string" ? new Date(body.billingCycleEnd) : undefined;
      const allowances: Allowance[] = [];
      const autoPct = planRecord.autoPercentUsed;
      if (typeof autoPct === "number") {
        allowances.push(allowanceOf("cursor_models (cycle)", autoPct, billingCycleEnd));
      }
      const apiPct = planRecord.apiPercentUsed;
      if (typeof apiPct === "number") {
        allowances.push(allowanceOf("other_models (cycle)", apiPct, billingCycleEnd));
      }
      if (allowances.length === 0) {
        const totalPct = planRecord.totalPercentUsed;
        if (typeof totalPct === "number") {
          allowances.push(allowanceOf("included (cycle)", totalPct, billingCycleEnd));
        }
      }
      // On-demand meter, if enabled and capped.
      const onDemand = (individual as Record<string, unknown>).onDemand;
      if (typeof onDemand === "object" && onDemand !== null) {
        const onDemandRecord = onDemand as Record<string, unknown>;
        const enabled = onDemandRecord.enabled;
        const used = onDemandRecord.used;
        const limit = onDemandRecord.limit;
        if (
          enabled === true &&
          typeof used === "number" &&
          typeof limit === "number" &&
          limit > 0
        ) {
          // Expose it as a percent of the on-demand cap.
          allowances.push({
            window: "on_demand (cycle)",
            usedPercent: (used / limit) * 100,
            resetsAt: billingCycleEnd,
          });
        }
      }

      if (allowances.length === 0) {
        return yield* new QuotaError({
          account: provider,
          detail: "cursor usage response carried no metered window",
          permanent: false,
        });
      }

      return {
        account: provider,
        plan: typeof body.membershipType === "string" ? body.membershipType : undefined,
        allowances,
      } satisfies Usage;
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof QuotaError ? cause : asQuotaError(provider, cause),
      ),
    );
});

// ------------------------------------------------------- google (antigravity)

const AgyBucket = S.Struct({
  id: S.String,
  window: S.String,
  remaining_fraction: S.Finite,
  reset_time: S.optional(S.NullOr(S.String)),
});

const AgyGroup = S.Struct({
  name: S.String,
  buckets: S.Array(AgyBucket),
});

const AgyUsageReply = S.Struct({
  status: S.optional(S.String),
  command: S.Struct({
    name: S.String,
    data: S.Struct({
      groups: S.Array(AgyGroup),
    }),
  }),
});

const AGY_GROUP_NAME: Record<AntigravityGroup, string> = {
  gemini: "Gemini Models",
  "claude-gpt": "Claude and GPT models",
};

const agyWindowMinutes = (window: string): number | undefined => {
  if (window === "weekly") return 7 * 24 * 60;
  if (window === "5h") return 5 * 60;
  return undefined;
};

const agyResetDate = (value: string | null | undefined): Date | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
};

/**
 * Reads one quota group out of `agy usage --json` into paced allowances.
 *
 * `agy` reports `remaining_fraction` in 0..1 and omits `reset_time` while a
 * bucket is unused at 100% remaining. Missing `reset_time` stays absent so
 * an unused bucket never enters a break.
 */
export const antigravityUsageFrom = (
  account: string,
  group: AntigravityGroup,
  body: unknown,
): Effect.Effect<Usage, QuotaError | S.SchemaError> =>
  Effect.gen(function* () {
    const decoded = yield* S.decodeUnknownEffect(AgyUsageReply)(body);
    const expected = AGY_GROUP_NAME[group];
    const matched = decoded.command.data.groups.find((one) => one.name === expected);
    if (matched === undefined || matched.buckets.length === 0) {
      return yield* new QuotaError({
        account,
        detail: `agy usage carried no windows for ${expected}`,
        permanent: false,
      });
    }
    return {
      account,
      plan: undefined,
      allowances: matched.buckets.map((bucket) => ({
        window: bucket.window,
        minutes: agyWindowMinutes(bucket.window),
        usedPercent: Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100)),
        resetsAt: agyResetDate(bucket.reset_time),
      })),
    } satisfies Usage;
  });

/**
 * Antigravity states both Google AI Pro quota groups in one `agy usage --json`
 * call. A short TTL cache shares that single process across concurrent reads
 * for the Gemini and Claude/GPT accounts within one tick.
 */
const antigravityProbe = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const readAll = Effect.gen(function* () {
    const process = yield* spawner.spawn(
      ChildProcess.make("agy", ["usage", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [exitCode, stdout, stderr] = yield* Effect.all(
      [
        process.exitCode,
        Stream.decodeText(process.stdout).pipe(Stream.mkString),
        Stream.decodeText(process.stderr).pipe(Stream.mkString),
      ],
      { concurrency: 3 },
    );
    const code = Number(exitCode);
    if (code !== 0) {
      const combined = `${stdout}\n${stderr}`.toLowerCase();
      const signedOut = combined.includes("not signed in");
      return yield* new QuotaError({
        account: "antigravity",
        detail: signedOut ? "agy is not signed in — run agy login" : `agy usage exited ${code}`,
        permanent: signedOut,
      });
    }
    return yield* S.decodeEffect(S.fromJsonString(AgyUsageReply))(stdout.trim());
  }).pipe(Effect.scoped);

  const shared = yield* Effect.cachedWithTTL(readAll, (exit) =>
    Exit.isSuccess(exit) ? Duration.seconds(30) : Duration.zero,
  );

  return (group: AntigravityGroup) =>
    (account: string): Effect.Effect<Usage, QuotaError> =>
      shared.pipe(
        Effect.flatMap((reply) => antigravityUsageFrom(account, group, reply)),
        Effect.mapError((cause) =>
          cause instanceof QuotaError
            ? new QuotaError({
                account,
                detail: cause.detail,
                permanent: cause.permanent,
              })
            : asQuotaError(account, cause),
        ),
      );
});

export const windowName = (rank: string, durationMins: number | undefined): string =>
  durationMins === undefined
    ? rank
    : durationMins >= 10080
      ? `${rank} (${Math.round(durationMins / 10080)}w)`
      : durationMins >= 1440
        ? `${rank} (${Math.round(durationMins / 1440)}d)`
        : `${rank} (${Math.round(durationMins / 60)}h)`;

const asQuotaError = (provider: string, cause: unknown): QuotaError =>
  cause instanceof QuotaError
    ? cause
    : new QuotaError({ account: provider, detail: String(cause), permanent: false });
