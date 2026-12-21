import { describe, expect, test } from "@effect/vitest";
import { quotaJson, resetsLabel, usedLabel, type QuotaReading } from "./format.ts";
import { DEFAULT_PACE, type Usage } from "./quota.ts";
import { spendsAccount, unread } from "./account.ts";
import type { WallHold } from "./wall-hold.ts";

describe("resetsLabel", () => {
  // A fixed local noon, so an offset of hours never crosses midnight by chance.
  const noon = new Date(2026, 9, 10, 12, 0);
  const after = (minutes: number) => new Date(noon.getTime() + minutes * 60000);

  test("the relative duration, plus the local hour it happens", () => {
    expect(resetsLabel(after(37), noon)).toMatch(/^in 37m at 12:37\sPM$/);
    expect(resetsLabel(after(125), noon)).toMatch(/^in 2h 5m at /);
    expect(resetsLabel(after(6 * 1440), noon)).toMatch(/^in 6d at /);
  });

  test("names the day when the reset is not today", () => {
    expect(resetsLabel(after(13 * 60), noon)).toMatch(/^in 13h at Oct 11, 1:00\sAM$/);
  });

  test("a reset that has passed still reads as now, never negative", () => {
    expect(resetsLabel(after(-1), noon)).toMatch(/^in 1m at /);
    expect(resetsLabel(after(1.5), noon)).toMatch(/^in 2m at /);
  });
});

describe("usedLabel", () => {
  test("a fractional share reads as a whole percent that never reaches 100 early", () => {
    expect(usedLabel(28.704166666666666)).toBe("28%");
    expect(usedLabel(99.6)).toBe("99%");
    expect(usedLabel(100)).toBe("100%");
  });
});

const openai = spendsAccount({ vendor: "openai", login: "subscription" });

const usage = (allowances: Usage["allowances"], plan?: string): Usage => ({
  account: "openai subscription",
  plan,
  allowances,
});

describe("quotaJson", () => {
  test("names each account's vendor and login, with absolute resets, rungs and freeAt", () => {
    const readings: ReadonlyArray<QuotaReading> = [
      {
        _tag: "usage",
        spends: openai,
        usage: usage(
          [
            { window: "rolling", usedPercent: 100, resetsAt: new Date("2026-09-07T04:30:00.000Z") },
            { window: "monthly", usedPercent: 20, resetsAt: new Date("2026-09-30T04:30:00.000Z") },
          ],
          "plus",
        ),
      },
      {
        _tag: "unreadable",
        spends: spendsAccount({ vendor: "anthropic", login: "subscription" }),
        detail: "oauth token expired",
      },
      {
        _tag: "unreadable",
        spends: unread("codex login", "codex is not signed in", true),
        detail: "codex is not signed in",
      },
    ];
    const report = JSON.parse(
      quotaJson(
        readings,
        (account) => [account],
        () => DEFAULT_PACE,
        [],
      ),
    );

    expect(report.accounts).toHaveLength(3);

    const first = report.accounts[0];
    expect(first).toMatchObject({
      account: "openai subscription",
      vendor: "openai",
      login: "subscription",
      plan: "plus",
      exhausted: true,
      rungs: ["openai subscription"],
    });
    // A spent account's freeAt is the last window to free it.
    expect(first.freeAt).toBe("2026-09-07T04:30:00.000Z");
    expect(first.allowances).toEqual([
      { window: "rolling", usedPercent: 100, resetsAt: "2026-09-07T04:30:00.000Z" },
      { window: "monthly", usedPercent: 20, resetsAt: "2026-09-30T04:30:00.000Z" },
    ]);

    expect(report.accounts[1]).toEqual({
      account: "anthropic subscription",
      vendor: "anthropic",
      login: "subscription",
      unreadable: "oauth token expired",
      holds: [],
    });
    // An unread login names who holds it and why, and no vendor it cannot know.
    expect(report.accounts[2]).toEqual({
      account: "codex login",
      vendor: null,
      login: null,
      unreadable: "codex is not signed in",
      holds: [],
    });
  });

  test("an unreadable account names each usage wall that holds it, with its end and text", () => {
    const readings: ReadonlyArray<QuotaReading> = [
      {
        _tag: "unreadable",
        spends: unread("anthropic subscription", "oauth token expired", false),
        detail: "oauth token expired",
      },
    ];
    const hold: WallHold = {
      account: "anthropic subscription",
      scope: { _tag: "Account", account: "anthropic subscription" },
      spends: readings[0]!.spends,
      until: new Date("2026-09-08T04:30:00.000Z"),
      wall: "usage limit reached",
      rungs: [],
      reviewers: [],
    };
    const report = JSON.parse(
      quotaJson(
        readings,
        () => [],
        () => DEFAULT_PACE,
        [hold],
      ),
    );
    expect(report.accounts[0].holds).toEqual([
      { scope: "account", breakUntil: "2026-09-08T04:30:00.000Z", wall: "usage limit reached" },
    ]);
  });

  test("a healthy account has a null freeAt and no exhausted flag", () => {
    const readings: ReadonlyArray<QuotaReading> = [
      {
        _tag: "usage",
        spends: openai,
        usage: usage([
          { window: "rolling", usedPercent: 20, resetsAt: new Date("2026-09-07T04:30:00.000Z") },
        ]),
      },
    ];
    const report = JSON.parse(
      quotaJson(
        readings,
        () => [],
        () => DEFAULT_PACE,
        [],
      ),
    );
    expect(report.accounts[0]).toMatchObject({ exhausted: false, freeAt: null });
  });
});
