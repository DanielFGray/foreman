import { describe, expect, it, test } from "@effect/vitest";
import { Usages } from "coding-plan-usage";
import type {
  FailureKind,
  PlanState,
  ProviderId,
  Reading,
  UsageReport,
  UsageWindow,
} from "coding-plan-usage/reading";
import { GoogleUsage, googleReport } from "coding-plan-usage/readers/google";
import { OpencodeUsage, opencodeReport } from "coding-plan-usage/readers/opencode";
import {
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Schema as S,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { definePlugin } from "trellis";
import { type Spends, spendsAccount } from "./account.ts";
import {
  exhausted,
  freeAt,
  breakOf,
  activeBreak,
  pacedSeats,
  quotaSpare,
  DEFAULT_PACE,
  windowBreak,
  Quota,
  QuotaError,
  type Allowance,
  type Usage,
  windowName,
} from "./quota.ts";

const GO = spendsAccount({ vendor: "opencode", login: "go" });

const usage = (allowances: Usage["allowances"]): Usage => ({
  account: "opencode go",
  plan: undefined,
  allowances,
});

const at = (iso: string) => new Date(iso);

describe("exhausted", () => {
  test("an account with room in every window has room", () => {
    expect(
      exhausted(
        usage([
          { window: "rolling", usedPercent: 0, resetsAt: at("2026-08-20T00:00:00Z") },
          { window: "weekly", usedPercent: 29, resetsAt: at("2026-08-24T00:00:00Z") },
        ]),
      ),
    ).toBe(false);
  });

  test("one window at its limit stops the account", () => {
    // The shortest spent window is what the next request meets. A monthly
    // allowance already spent does not become spendable because the rolling
    // hour is empty, so any window at 100% is the whole answer.
    expect(
      exhausted(
        usage([
          { window: "rolling", usedPercent: 0, resetsAt: at("2026-08-20T00:00:00Z") },
          { window: "monthly", usedPercent: 100, resetsAt: at("2026-09-05T00:00:00Z") },
        ]),
      ),
    ).toBe(true);
  });

  test("an account nothing could be read for is not treated as spent", () => {
    // An unreachable usage endpoint is foreman's own network trouble. Reading
    // silence as "no allowance left" would stop the fleet on it, which is the
    // opposite of what the gate is for.
    expect(exhausted(usage([]))).toBe(false);
  });
});

describe("freeAt", () => {
  test("cannot give a reset while a spent window has no reset time", () => {
    expect(
      freeAt(
        usage([
          { window: "weekly", usedPercent: 100, resetsAt: new Date("2026-12-16T00:00:00Z") },
          { window: "monthly", usedPercent: 100, resetsAt: undefined },
        ]),
      ),
    ).toBeUndefined();
  });

  test("waits out the last window to reset, not the first", () => {
    // Room returns only when every spent window has reset. Reporting the
    // earliest would promise a fleet that is still stopped.
    expect(
      freeAt(
        usage([
          { window: "weekly", usedPercent: 100, resetsAt: at("2026-08-24T00:00:00Z") },
          { window: "monthly", usedPercent: 100, resetsAt: at("2026-09-05T00:00:00Z") },
        ]),
      ),
    ).toEqual(at("2026-09-05T00:00:00Z"));
  });

  test("ignores when a window with room resets", () => {
    expect(
      freeAt(
        usage([
          { window: "rolling", usedPercent: 0, resetsAt: at("2026-12-01T00:00:00Z") },
          { window: "weekly", usedPercent: 100, resetsAt: at("2026-08-24T00:00:00Z") },
        ]),
      ),
    ).toEqual(at("2026-08-24T00:00:00Z"));
  });

  test("an account with room has no reset to wait for", () => {
    expect(
      freeAt(usage([{ window: "weekly", usedPercent: 4, resetsAt: undefined }])),
    ).toBeUndefined();
  });
});

describe("windowName", () => {
  test("puts the length back on a window codex names only by rank", () => {
    // "primary" is a week on one plan and a day on another, so the rank alone
    // is nothing an operator can plan around.
    expect(windowName("primary", 10080)).toBe("primary (1w)");
    expect(windowName("secondary", 1440)).toBe("secondary (1d)");
    expect(windowName("primary", 300)).toBe("primary (5h)");
  });

  test("leaves a window whose length was not stated alone", () => {
    expect(windowName("primary", undefined)).toBe("primary");
  });
});

const NOW = Date.parse("2026-12-14T22:52:58Z");
const MINUTE = 60_000;
const GEMINI = spendsAccount({ vendor: "google", login: "gemini" });
const CLAUDE_GPT = spendsAccount({ vendor: "google", login: "claude-gpt" });
const CLAUDE = spendsAccount({ vendor: "anthropic", login: "subscription" });
const CODEX = spendsAccount({ vendor: "openai", login: "subscription" });
const CURSOR = spendsAccount({ vendor: "cursor", login: "subscription" });

const windowOf = (key: string, used: number, resetsAt = NOW + 60 * MINUTE): UsageWindow => ({
  key,
  label: key,
  used,
  resetsAt: Option.some(resetsAt),
  length: Option.some(300 * MINUTE),
});

const reportOf = (...windows: ReadonlyArray<UsageWindow>): UsageReport => ({
  plan: Option.some("Pro"),
  windows,
  sections: [],
  overage: Option.none(),
});

const active = (report: UsageReport): PlanState => ({ _tag: "Active", report, at: NOW });

const failed = (kind: FailureKind, last: Option.Option<UsageReport>): PlanState => ({
  _tag: "Failed",
  kind,
  reason: `the provider said ${kind}`,
  last: Option.map(last, (report) => ({ report, at: NOW })),
});

const readingOf = (id: ProviderId, state: PlanState, nextAt = NOW + 5 * MINUTE): Reading => ({
  id,
  name: id,
  dashboard: `https://example.com/${id}`,
  state,
  checkedAt: NOW,
  nextAt,
  rejections: 0,
  isReading: false,
});

/** The quotas over one made-up reader, which counts how often it is followed. */
const quotaOver = (id: ProviderId, changes: Stream.Stream<Reading>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const follows = yield* Ref.make(0);
    const reader = definePlugin({
      id: `usage-${id}`,
      inject: { usages: Usages },
      activate: ({ usages }) =>
        usages.add({
          id,
          changes: Stream.unwrap(
            Effect.as(
              Ref.update(follows, (n) => n + 1),
              changes,
            ),
          ),
          refresh: Effect.void,
        }),
    });
    const services = yield* Layer.build(Quota.layerReaders([reader]));
    return { quota: Context.get(services, Quota), follows: Ref.get(follows) };
  });

/** What foreman makes of one state of one provider. */
const usageIn = (spends: Spends, id: ProviderId, state: PlanState) =>
  Effect.flatMap(quotaOver(id, Stream.make(readingOf(id, state))), ({ quota }) =>
    quota.usage(spends),
  );

describe("an account's usage in the shared reading", () => {
  it.effect("the monthly window of opencode go is about 23% into its 31-day cycle, on break", () =>
    Effect.gen(function* () {
      // The window is the month from 7 Dec 16:33:50Z to 7 Jan 16:33:50Z; at
      // 22:52:58Z on 14 Dec about 23% of it has passed, while 58% is spent.
      const reply = yield* S.decodeEffect(OpencodeUsage)({
        usage: {
          rolling: { percent: 21, resetsAt: "2026-12-15T01:49:37.000Z" },
          weekly: { percent: 31, resetsAt: "2026-12-21T00:00:00.000Z" },
          monthly: { percent: 58, resetsAt: "2027-01-07T16:33:50.000Z" },
          daily: { percent: 90, resetsAt: "2026-12-15T00:00:00.000Z" },
        },
      });
      const found = yield* usageIn(GO, "opencode", active(yield* opencodeReport(reply)));
      expect(found.allowances.map((one) => [one.window, one.minutes])).toEqual([
        ["rolling", 300],
        ["weekly", 10080],
        ["monthly", 31 * 24 * 60],
        // A window whose length opencode does not state stays unpaced.
        ["daily", undefined],
      ]);
      const windows = breakOf(found, new Date(NOW), DEFAULT_PACE)?.windows ?? [];
      const monthly = windows.find((one) => one.window === "monthly");
      expect(monthly?.usedPercent).toBe(58);
      expect(monthly?.elapsedPercent).toBeCloseTo(23.43, 1);
    }),
  );

  it.effect("each Google account reads its own group of models", () =>
    Effect.gen(function* () {
      const reply = yield* S.decodeEffect(GoogleUsage)({
        command: {
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { window: "5h", remaining_fraction: 0.93, reset_time: "2026-12-19T20:49:44Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [{ window: "weekly", remaining_fraction: 1 }],
              },
            ],
          },
        },
      });
      const { quota, follows } = yield* quotaOver(
        "google",
        Stream.make(readingOf("google", active(yield* googleReport(reply)))),
      );
      const gemini = yield* quota.usage(GEMINI);
      expect(gemini).toMatchObject({
        account: "google gemini",
        allowances: [{ window: "5h", minutes: 300, resetsAt: at("2026-12-19T20:49:44Z") }],
      });
      expect(gemini.allowances[0]?.usedPercent).toBeCloseTo(7, 5);
      const others = yield* quota.usage(CLAUDE_GPT);
      expect(others.allowances).toEqual([
        { window: "weekly", minutes: 10080, usedPercent: 0, resetsAt: undefined },
      ]);
      // An unused window has no reset time and never puts the account on break.
      expect(breakOf(others, new Date(NOW), DEFAULT_PACE)).toBeUndefined();
      expect(yield* follows).toBe(1);
    }),
  );

  it.effect("a group of models that the reading leaves out is unreadable, not room", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        usageIn(CLAUDE_GPT, "google", active(reportOf(windowOf("5h", 7)))),
      );
      expect(error).toMatchObject({ _tag: "QuotaError", permanent: false });
    }),
  );

  it.effect("a spent window of one Claude model does not stop the account", () =>
    Effect.gen(function* () {
      const found = yield* usageIn(
        CLAUDE,
        "claude",
        active({
          ...reportOf(
            windowOf("five_hour", 32),
            windowOf("seven_day", 12),
            windowOf("seven_day Opus", 100),
          ),
          overage: Option.some({ key: "extra_usage", used: 4, resetsAt: Option.none() }),
        }),
      );
      expect(found.allowances.map((one) => [one.window, one.usedPercent])).toEqual([
        ["five_hour", 32],
        ["seven_day", 12],
        ["extra_usage (credits)", 4],
      ]);
      expect(exhausted(found)).toBe(false);
    }),
  );

  it.effect("codex windows carry their length in their name", () =>
    Effect.gen(function* () {
      const found = yield* usageIn(CODEX, "codex", active(reportOf(windowOf("primary", 5))));
      expect(found.allowances.map((one) => one.window)).toEqual(["primary (5h)"]);
    }),
  );

  it.effect("Cursor's split windows replace the whole one, and none is paced", () =>
    Effect.gen(function* () {
      const whole = windowOf("included", 50);
      const split = yield* usageIn(
        CURSOR,
        "cursor",
        active({
          ...reportOf(whole, windowOf("cursor_models", 90), windowOf("other_models", 10)),
          overage: Option.some({ key: "on_demand", used: 25, resetsAt: Option.none() }),
        }),
      );
      expect(split.allowances.map((one) => [one.window, one.minutes])).toEqual([
        ["cursor_models (cycle)", undefined],
        ["other_models (cycle)", undefined],
        ["on_demand (cycle)", undefined],
      ]);
      const single = yield* usageIn(CURSOR, "cursor", active(reportOf(whole)));
      expect(single.allowances.map((one) => one.window)).toEqual(["included (cycle)"]);
    }),
  );

  it.effect("an account with no numbers is unreadable, and says whether that can pass", () =>
    Effect.gen(function* () {
      const last = Option.some(reportOf(windowOf("rolling", 40)));
      const states: ReadonlyArray<readonly [PlanState, boolean]> = [
        [{ _tag: "NotFound" }, true],
        [{ _tag: "SignedOut", reason: "signed out" }, true],
        [{ _tag: "NoPlan", free: Option.none() }, true],
        [failed("rejected", last), true],
        [failed("expired", last), true],
        [failed("unreachable", last), false],
        [failed("rate_limited", last), false],
      ];
      for (const [state, permanent] of states) {
        const error = yield* Effect.flip(usageIn(GO, "opencode", state));
        expect(error).toMatchObject({ _tag: "QuotaError", account: "opencode go", permanent });
      }
    }),
  );

  it.effect("a spent account stays spent through an outage, until its reset", () =>
    Effect.gen(function* () {
      const reset = NOW + 3 * MINUTE;
      const outage = failed("unreachable", Option.some(reportOf(windowOf("rolling", 100, reset))));
      const { quota } = yield* quotaOver(
        "opencode",
        Stream.make(readingOf("opencode", outage, NOW + 60 * MINUTE)),
      );
      expect(exhausted(yield* quota.usage(GO))).toBe(true);
      yield* TestClock.adjust(Duration.minutes(3));
      expect(yield* Effect.flip(quota.usage(GO))).toMatchObject({
        detail: "the provider said unreachable",
      });
    }),
  );
});

describe("waiting for a current reading", () => {
  const healthy = active(reportOf(windowOf("rolling", 29)));

  it.effect("a reading that is due is not used; the one after it is", () =>
    Effect.gen(function* () {
      const old = readingOf("opencode", active(reportOf(windowOf("rolling", 5))), NOW);
      const { quota } = yield* quotaOver(
        "opencode",
        Stream.make(old, { ...old, isReading: true }, readingOf("opencode", healthy)),
      );
      expect((yield* quota.usage(GO)).allowances[0]?.usedPercent).toBe(29);
    }),
  );

  it.effect("a provider that never answers is unreadable, and is left alone for two minutes", () =>
    Effect.gen(function* () {
      const old = readingOf("opencode", healthy, NOW);
      const waits = yield* Queue.unbounded<Reading>();
      const { quota, follows } = yield* quotaOver(
        "opencode",
        Stream.make(old).pipe(
          Stream.tap((reading) => Queue.offer(waits, reading)),
          Stream.concat(Stream.never),
        ),
      );
      const waiting = yield* Effect.forkChild(Effect.flip(quota.usage(GO)));
      yield* Queue.take(waits);
      yield* TestClock.adjust(Duration.seconds(35));
      expect(yield* Fiber.join(waiting)).toEqual(
        new QuotaError({ account: "opencode go", detail: "no answer in 35s", permanent: false }),
      );
      yield* TestClock.adjust(Duration.seconds(119));
      yield* Effect.flip(quota.usage(GO));
      expect(yield* follows).toBe(1);
      yield* TestClock.adjust(Duration.seconds(1));
      const again = yield* Effect.forkChild(Effect.flip(quota.usage(GO)));
      yield* Queue.take(waits);
      yield* TestClock.adjust(Duration.seconds(35));
      yield* Fiber.join(again);
      expect(yield* follows).toBe(2);
    }),
  );

  it.effect("callers at the same time share one wait, and a reading serves for a minute", () =>
    Effect.gen(function* () {
      const { quota, follows } = yield* quotaOver(
        "opencode",
        Stream.make(readingOf("opencode", healthy)),
      );
      yield* Effect.all([quota.usage(GO), quota.usage(GO)], { concurrency: "unbounded" });
      yield* TestClock.adjust(Duration.seconds(59));
      yield* quota.usage(GO);
      expect(yield* follows).toBe(1);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* quota.usage(GO);
      expect(yield* follows).toBe(2);
    }),
  );
});

describe("pace", () => {
  const HOUR = 3_600_000;
  const now = new Date("2026-01-01T12:00:00Z");
  /** A window of `hours`, `elapsed` of the way through, `used` percent spent. */
  const window = (hours: number, elapsed: number, used: number) => ({
    window: "w",
    usedPercent: used,
    minutes: hours * 60,
    resetsAt: new Date(now.getTime() + hours * HOUR * (1 - elapsed)),
  });

  const over = (allowance: Allowance) => windowBreak(allowance, now, DEFAULT_PACE) !== undefined;

  test("a window spending faster than the clock is over pace", () => {
    expect(over(window(5, 0.5, 60))).toBe(true);
    expect(over(window(5, 0.5, 40))).toBe(false);
  });

  test("a window exactly on pace is not over it", () => {
    expect(over(window(5, 0.5, 50))).toBe(false);
  });

  test("the first 10% of an allowance is free whatever the clock says", () => {
    expect(DEFAULT_PACE).toEqual({ freeSharePercent: 10, marginPercent: 0 });
    // 5% of the window has passed: 9% used is inside the floor, 12% is over it.
    expect(over(window(168, 0.05, 9))).toBe(false);
    expect(over(window(168, 0.05, 10))).toBe(false);
    expect(over(window(168, 0.05, 12))).toBe(true);
  });

  test("a window is judged from its start, with no warm-up", () => {
    expect(over(window(5, 0.02, 11))).toBe(true);
    expect(over(window(5, 0.2, 21))).toBe(true);
    expect(over(window(5, 0.2, 19))).toBe(false);
  });

  test("a window with no known length or reset has no pace", () => {
    expect(over({ ...window(5, 0.5, 90), minutes: undefined })).toBe(false);
    expect(over({ ...window(5, 0.5, 90), resetsAt: undefined })).toBe(false);
  });

  test("a window already past its reset is never over pace below the wall", () => {
    expect(over({ ...window(5, 0.5, 99), resetsAt: new Date(now.getTime() - 1) })).toBe(false);
  });

  test("the break ends when the elapsed fraction reaches the used fraction", () => {
    const week = window(168, 0.05, 12);
    const start = (week.resetsAt as Date).getTime() - 168 * HOUR;
    expect(windowBreak(week, now, DEFAULT_PACE)?.until.getTime()).toBe(start + 0.12 * 168 * HOUR);
    // At that instant the window is on pace again.
    const later = new Date(start + 0.12 * 168 * HOUR);
    expect(windowBreak(week, later, DEFAULT_PACE)).toBeUndefined();
  });

  test("over pace exactly when usage exceeds the elapsed fraction, across windows", () => {
    for (const hours of [5, 24, 168]) {
      for (let e = 0.15; e <= 1; e += 0.05) {
        for (let used = 0; used < 100; used += 5) {
          // The boundary itself is float-fuzzy: the property holds a hair either side.
          if (Math.abs(used - e * 100) < 0.01) continue;
          expect(over(window(hours, e, used))).toBe(used > Math.max(e * 100, 10));
        }
      }
    }
  });

  test("an account is on break until the latest end over its windows that are over pace", () => {
    const short = window(5, 0.5, 60);
    const long = window(168, 0.5, 80);
    const found = breakOf(usage([short, long, window(24, 0.5, 20)]), now, DEFAULT_PACE);
    expect(found?.windows).toHaveLength(2);
    expect(found?.until).toEqual(windowBreak(long, now, DEFAULT_PACE)?.until);
    expect(
      breakOf(usage([window(5, 0.5, 10), window(168, 0.5, 20)]), now, DEFAULT_PACE),
    ).toBeUndefined();
  });

  test("a margin keeps an account a few points over its clock off break", () => {
    // Half through the window, 53% used: 3 points over pace.
    const spend = window(5, 0.5, 53);
    expect(windowBreak(spend, now, DEFAULT_PACE)).toBeDefined();
    expect(windowBreak(spend, now, { ...DEFAULT_PACE, marginPercent: 3 })).toBeUndefined();
    expect(windowBreak(spend, now, { ...DEFAULT_PACE, marginPercent: 2 })).toBeDefined();
    // The break still ends when the clock catches the spend, margin or not.
    expect(windowBreak(spend, now, { ...DEFAULT_PACE, marginPercent: 2 })?.until).toEqual(
      windowBreak(spend, now, DEFAULT_PACE)?.until,
    );
  });

  test("a larger free share lets an early burst through", () => {
    const burst = window(168, 0.05, 20);
    expect(windowBreak(burst, now, DEFAULT_PACE)).toBeDefined();
    expect(windowBreak(burst, now, { ...DEFAULT_PACE, freeSharePercent: 25 })).toBeUndefined();
  });

  test("an unreadable account (no windows) is not on break", () => {
    expect(breakOf(usage([]), now, DEFAULT_PACE)).toBeUndefined();
  });

  test("an unreadable reading carries a previously known break only until its end", () => {
    const known = breakOf(usage([window(5, 0.5, 80)]), now, DEFAULT_PACE);
    expect(activeBreak(known, now)).toEqual(known);
    expect(activeBreak(known, new Date(now.getTime() + 8 * 24 * 60 * 60_000))).toBeUndefined();
    expect(activeBreak(undefined, now)).toBeUndefined();
  });

  test("pacedSeats collects the seats of accounts on break only", () => {
    const onBreak = breakOf(usage([window(5, 0.5, 80)]), now, DEFAULT_PACE);
    const hot = { onBreak, rungs: ["a"], reviewers: ["ra"] };
    const cool = { onBreak: undefined, rungs: ["b"], reviewers: ["rb"] };
    expect(pacedSeats([hot, cool])).toEqual({ author: new Set(["a"]), review: new Set(["ra"]) });
  });
});

describe("quotaSpare with wall holds", () => {
  const row = (rungs: string[], held: string[]) => ({
    allowances: [],
    onBreak: undefined,
    rungs,
    reviewers: [],
    holds: held.length === 0 ? [] : [{ rungs: held, reviewers: [] }],
  });

  test("an account whose every seat is held is not spare", () => {
    expect(quotaSpare([row(["paid"], ["paid"])])).toBe(false);
  });

  test("an account whose seats are all unmetered is held by the seats its hold names", () => {
    expect(quotaSpare([row([], ["free"])])).toBe(false);
  });

  test("a hold on part of an account's seats leaves the rest spare", () => {
    expect(quotaSpare([row(["paid"], ["free"])])).toBe(true);
  });

  test("another account with room keeps the fleet spare", () => {
    expect(quotaSpare([row([], ["free"]), row(["haiku"], [])])).toBe(true);
  });
});
