import { describe, expect, test } from "@effect/vitest";
import { spendsAccount } from "../account.ts";
import { breakEndFor, noSeat, type Provider } from "./model.ts";

const account = (provider: string, rungs: string[], until?: Date): Provider => ({
  account: provider,
  spends: spendsAccount({ vendor: "other", provider, login: "key" }),
  plan: undefined,
  allowances: [],
  rungs,
  reviewers: [],
  unreadable: undefined,
  onBreak: until === undefined ? undefined : { until, windows: [] },
  holds: [],
});

describe("why a block has no seat", () => {
  const soon = new Date("2026-12-11T15:00:00Z");
  const later = new Date("2026-12-12T15:00:00Z");
  const providers = [account("a", ["pinned"], later), account("b", ["other"], soon)];

  test("a rung held by a break says the account is on break, not that no account has room", () => {
    const end = breakEndFor(providers, "pinned");
    expect(end).toEqual(later);
    expect(noSeat("author", "pinned", "Waiting", end)).toContain("is on break until");
    expect(noSeat("author", "pinned", "Waiting", end)).not.toContain("no account with room");
  });

  test("the ladder waits for the earliest end among accounts on break", () => {
    expect(breakEndFor(providers, "ladder")).toEqual(soon);
  });

  test("a seat on an account that is not on break keeps the plain message", () => {
    expect(breakEndFor([account("c", ["free"])], "free")).toBeUndefined();
    expect(noSeat("author", "free", "Waiting")).toBe("no account with room for free");
  });
});
