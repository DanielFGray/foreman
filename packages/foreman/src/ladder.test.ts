import { describe, expect, test } from "@effect/vitest";
import { spendsUnder } from "./scratch-store.ts";
import { Array as Arr } from "effect";
import { spendsName } from "./account.ts";
import {
  authorFor,
  dispatchable,
  floorFor,
  startFloorFor,
  highestFailure,
  type Ladder,
  accountOf,
  accountsOf,
  rankOf,
  levelSpent,
  rungsOn,
} from "./ladder.ts";

/** A rung spending the account its harness and model reach on the test logins. */
const rung = (name: string, extra: Partial<Ladder[number]> = {}): Ladder[number] => ({
  name,
  harness: "opencode",
  model: undefined,
  level: 0,
  enabled: true,
  author: true,
  unmetered: false,
  ...extra,
  spends: spendsUnder(extra.harness ?? "opencode", extra.model),
});

/** The rungs, each alone in its level, cheapest first: the ladder before levels. */
const stacked = (rungs: Ladder): Ladder => Arr.map(rungs, (one, level) => ({ ...one, level }));

const cheap = rung("cheap", { model: "opencode/deepseek-v4-pro" });
const middle = rung("middle", { model: "opencode/claude-sonnet-5", level: 1 });
const top = rung("top", { harness: "claude", level: 2 });
const ladder: Ladder = [cheap, middle, top];

describe("authorFor", () => {
  test("starts a task nothing has failed at the bottom", () => {
    const choice = authorFor(ladder, [], 1);
    expect(choice).toEqual({ _tag: "Dispatch", rung: cheap });
  });

  test("takes the cheapest rung above every rung that failed it", () => {
    expect(authorFor(ladder, ["cheap"], 1)).toEqual({ _tag: "Dispatch", rung: middle });
    // Order among the charged rungs says nothing; the highest-ranked failure is the floor.
    expect(authorFor(ladder, ["middle", "cheap"], 1)).toEqual({ _tag: "Dispatch", rung: top });
  });

  test("hands a task every rung has failed to the operator", () => {
    expect(authorFor(ladder, ["cheap", "middle", "top"], 1)).toEqual({ _tag: "Yours" });
  });

  test("steps over an account this same tick is already spending", () => {
    // The two cheapest rungs share one account and the third does not, so a burst
    // that took the cheapest again would run the whole tick off one wallet.
    expect(authorFor(ladder, [], 1, new Set(), new Set(["opencode zen"]))).toEqual({
      _tag: "Dispatch",
      rung: top,
    });
  });

  test("takes the ordinary rung when every account is already being spent", () => {
    // A preference and never a wall: an account with room is not spent, and a
    // task must not wait for a reset that nothing is waiting on.
    const oneAccount: Ladder = stacked([cheap, middle]);
    expect(authorFor(oneAccount, [], 1, new Set(), new Set(["opencode"]))).toEqual({
      _tag: "Dispatch",
      rung: cheap,
    });
  });

  test("ignores a failure naming a rung the config has dropped", () => {
    // Deleting the entry drops the model from the rating, so what it recorded
    // cannot position anything.
    expect(authorFor(ladder, ["retired"], 1)).toEqual({ _tag: "Dispatch", rung: cheap });
  });

  test("keeps the floor a retired rung earned while it holds its rank", () => {
    // The whole point of `enabled: false`: the rung is never dispatched, but
    // work that outgrew it must not drop back below it.
    const retired: Ladder = stacked([cheap, rung("middle", { enabled: false }), top]);
    expect(authorFor(retired, ["middle"], 1)).toEqual({ _tag: "Dispatch", rung: top });
    expect(authorFor(retired, ["cheap"], 1)).toEqual({ _tag: "Dispatch", rung: top });
  });

  test("steps over a spent account to a rung that can pay", () => {
    // An allowance is evidence about a wallet, never about a model, so nothing
    // is recorded and the task simply runs dearer this tick.
    expect(authorFor(ladder, [], 1, new Set(["cheap"]))).toEqual({
      _tag: "Dispatch",
      rung: middle,
    });
  });

  test("waits, rather than parking on the operator, when only money is missing", () => {
    // The two must not collapse: this one clears itself when the account
    // resets, and no decision the operator can write changes it.
    expect(authorFor(ladder, [], 1, new Set(["cheap", "middle", "top"]))).toEqual({
      _tag: "Waiting",
      walled: ["cheap", "middle", "top"],
      onBreak: [],
    });
    expect(authorFor(ladder, ["cheap", "middle"], 1, new Set(["top"]))).toEqual({
      _tag: "Waiting",
      walled: ["top"],
      onBreak: [],
    });
  });

  test("skips a rung whose author role is off", () => {
    const roles: Ladder = stacked([rung("cheap", { author: false }), middle, top]);
    expect(authorFor(roles, [], 1)).toEqual({ _tag: "Dispatch", rung: middle });
  });
});

describe("authorFor across a level", () => {
  // Three peers between a bottom and a top level.
  const low = rung("low");
  const one = rung("one", { level: 1 });
  const two = rung("two", { level: 1 });
  const three = rung("three", { level: 1 });
  const high = rung("high", { harness: "claude", level: 2 });
  const levels: Ladder = [low, one, two, three, high];
  const at = (ms: number) => new Date(ms);

  test("takes the peer whose last start is oldest", () => {
    const starts = new Map([
      ["one", at(3000)],
      ["two", at(1000)],
      ["three", at(2000)],
    ]);
    expect(authorFor(levels, ["low"], 1, new Set(), new Set(), starts)).toEqual({
      _tag: "Dispatch",
      rung: two,
    });
  });

  test("takes a peer that never started before one that has", () => {
    const starts = new Map([["one", at(1000)]]);
    expect(authorFor(levels, ["low"], 1, new Set(), new Set(), starts)).toEqual({
      _tag: "Dispatch",
      rung: two,
    });
  });

  test("takes the peers in rank order when no run has started", () => {
    expect(authorFor(levels, ["low"], 1)).toEqual({ _tag: "Dispatch", rung: one });
  });

  test("keeps a lower level ahead of an older start", () => {
    const starts = new Map([
      ["low", at(5000)],
      ["one", at(1000)],
    ]);
    expect(authorFor(levels, [], 1, new Set(), new Set(), starts)).toEqual({
      _tag: "Dispatch",
      rung: low,
    });
  });

  test("climbs past the whole level on one failure in it", () => {
    expect(authorFor(levels, ["two"], 1)).toEqual({ _tag: "Dispatch", rung: high });
    expect(floorFor(levels, ["two"])).toBe(2);
    expect(highestFailure(levels, ["low", "three"])).toBe("three");
  });
});

describe("floorFor", () => {
  test("is the level above the highest failed level", () => {
    expect(floorFor(ladder, [])).toBe(0);
    expect(floorFor(ladder, ["cheap"])).toBe(1);
    expect(floorFor(ladder, ["cheap", "middle"])).toBe(2);
    expect(floorFor(ladder, ["unknown"])).toBe(0);
  });
});

describe("startFloorFor", () => {
  const bottom = rung("bottom", { level: 1 });
  const mid = rung("mid", { harness: "claude", level: 2 });
  const tall = rung("tall", { harness: "codex", level: 3 });
  const sized = [bottom, mid, tall];

  test("starts sizes 1 and 2 at the bottom level", () => {
    expect(startFloorFor(sized, 1)).toBe(1);
    expect(startFloorFor(sized, 2)).toBe(1);
  });

  test("starts a larger or unlabeled task one level above the bottom", () => {
    expect(startFloorFor(sized, 3)).toBe(2);
    expect(startFloorFor(sized, 7)).toBe(2);
    expect(startFloorFor(sized, undefined)).toBe(2);
  });

  test("starts every task at the bottom when no level sits above it", () => {
    expect(startFloorFor([bottom], undefined)).toBe(1);
  });

  test("skips a level above the bottom with no rung able to author", () => {
    const retired = rung("mid", { harness: "claude", level: 2, enabled: false });
    const notAuthor = rung("tall", { harness: "codex", level: 3, author: false });
    expect(startFloorFor([bottom, retired, tall], 3)).toBe(3);
    expect(startFloorFor([bottom, retired, notAuthor], 3)).toBe(1);
  });
});

describe("authorFor by task size", () => {
  const bottom = rung("bottom", { level: 1 });
  const mid = rung("mid", { harness: "claude", level: 2 });
  const tall = rung("tall", { harness: "codex", level: 3 });
  const sized = [bottom, mid, tall];

  test("gives a small task the bottom rung", () => {
    expect(authorFor(sized, [], 1)).toEqual({ _tag: "Dispatch", rung: bottom });
  });

  test("gives a larger or unlabeled task the rung above the bottom", () => {
    expect(authorFor(sized, [], 3)).toEqual({ _tag: "Dispatch", rung: mid });
    expect(authorFor(sized, [], undefined)).toEqual({ _tag: "Dispatch", rung: mid });
  });

  test("never parks a larger task on a level with no rung able to author", () => {
    const retired = rung("mid", { harness: "claude", level: 2, enabled: false });
    const notAuthor = rung("tall", { harness: "codex", level: 3, author: false });
    expect(authorFor([bottom, retired, notAuthor], [], 3)).toEqual({
      _tag: "Dispatch",
      rung: bottom,
    });
  });

  test("lets a failure above the start level raise the floor further", () => {
    expect(authorFor(sized, ["mid"], 3)).toEqual({ _tag: "Dispatch", rung: tall });
    expect(authorFor(sized, ["bottom"], 1)).toEqual({ _tag: "Dispatch", rung: mid });
  });
});

describe("rankOf", () => {
  test("places a configured rung and nothing else", () => {
    expect(rankOf(ladder, "middle")).toBe(1);
    expect(rankOf(ladder, "retired")).toBeUndefined();
  });
});

describe("highestFailure", () => {
  test("names a failure at the level an operator's correction takes back", () => {
    expect(highestFailure(ladder, ["cheap", "middle"])).toBe("middle");
    expect(highestFailure(ladder, [])).toBeUndefined();
  });

  test("skips a failure that cannot be positioned", () => {
    // It is holding the task nowhere, so removing it would correct nothing.
    expect(highestFailure(ladder, ["cheap", "retired"])).toBe("cheap");
    expect(highestFailure(ladder, ["retired"])).toBeUndefined();
  });
});

describe("dispatchable", () => {
  test("offers only the rungs that can run", () => {
    const retired: Ladder = stacked([cheap, rung("middle", { enabled: false }), top]);
    expect(dispatchable(retired).map((entry) => entry.name)).toEqual(["cheap", "top"]);
  });
});

describe("levelSpent", () => {
  test("retries in place until the rung's attempts run out", () => {
    // A crash, a timeout and a usage wall say nothing about the model, so the
    // first attemptsPerLevel - 1 failures stay on the rung.
    expect(levelSpent(1, 2)).toBe(false);
    expect(levelSpent(2, 3)).toBe(false);
  });

  test("fails the rung on the attempt that reaches the limit", () => {
    expect(levelSpent(2, 2)).toBe(true);
    expect(levelSpent(3, 3)).toBe(true);
    expect(levelSpent(4, 2)).toBe(true);
  });

  test("with attemptsPerLevel 1, every stopped run fails the rung", () => {
    expect(levelSpent(1, 1)).toBe(true);
  });
});

describe("accountOf", () => {
  test("names the account the seat's login spends", () => {
    expect(accountOf(cheap)).toBe("opencode zen");
    expect(accountOf(top)).toBe("anthropic subscription");
  });

  test("keys a seat whose login is unread by the login that holds it", () => {
    // opencode running whatever it defaults to could be signed in to anything,
    // so it is one unread key, never a guess at a vendor.
    expect(accountOf(rung("bare"))).toBe("opencode login");
  });
});

describe("accountsOf", () => {
  const names = (ladder: Ladder) => accountsOf(ladder).map(spendsName);

  test("names each account once, however many rungs draw on it", () => {
    expect(names([...ladder, rung("again", { model: "opencode/other", level: 3 })])).toEqual([
      "opencode zen",
      "anthropic subscription",
    ]);
  });

  test("leaves out an account only a retired rung spends", () => {
    // Nothing will spend it again, and an allowance nothing can spend is not
    // news the operator has to read every tick.
    const retired: Ladder = stacked([
      cheap,
      middle,
      rung("top", { harness: "claude", enabled: false }),
    ]);
    expect(names(retired)).toEqual(["opencode zen"]);
  });

  test("leaves out an account whose every rung is fed by a promotional pool", () => {
    // No reading of it could stop a dispatch, and it is probed once a tick.
    const promo: Ladder = stacked([
      rung("promo", { model: "opencode-go/ox-alpha-free", unmetered: true }),
      rung("sponsored", { model: "opencode-go/kimi-free", unmetered: true }),
    ]);
    expect(names(promo)).toEqual([]);
  });

  test("still names an account that also has a metered rung", () => {
    // The metered rung is what makes the reading worth having.
    const mixed: Ladder = stacked([
      rung("promo", { model: "opencode-go/ox-alpha-free", unmetered: true }),
      rung("metered", { model: "opencode-go/kimi-k2.5" }),
    ]);
    expect(names(mixed)).toEqual(["opencode go"]);
  });
});

describe("rungsOn", () => {
  test("names every rung a spent account stops", () => {
    // The point of the whole reading: one exhausted account takes out every
    // rung behind it, so climbing within it buys nothing.
    expect(rungsOn(ladder, "opencode zen")).toEqual(["cheap", "middle"]);
    expect(rungsOn(ladder, "anthropic subscription")).toEqual(["top"]);
  });

  test("leaves out a rung the account's percentage does not describe", () => {
    // The one false wall there is. A promotional model draws on another pool,
    // so walling it on the metered percentage passes over work the account can
    // still pay for, and the task waits for a reset that does not free that pool.
    const promo: Ladder = stacked([
      rung("promo", { model: "opencode-go/ox-alpha-free", unmetered: true }),
      rung("metered", { model: "opencode-go/kimi-k2.5" }),
    ]);
    expect(rungsOn(promo, "opencode go")).toEqual(["metered"]);
  });

  test("stops nothing on an account whose rungs are all unmetered", () => {
    expect(
      rungsOn(
        [rung("promo", { model: "opencode-go/ox-alpha-free", unmetered: true })],
        "opencode go",
      ),
    ).toEqual([]);
  });
});

describe("authorFor break", () => {
  const peers = (): Ladder => [rung("a", { model: "acct-a/m" }), rung("b", { model: "acct-b/m" })];
  const pick = (ladder: Ladder, paced: string[]) => {
    const choice = authorFor(ladder, [], 1, new Set(), new Set(), new Map(), new Set(paced));
    return choice._tag === "Dispatch" ? choice.rung.name : choice._tag;
  };

  test("passes over a peer on break when another peer is on pace", () => {
    expect(pick(peers(), ["a"])).toBe("b");
  });

  test("starts nothing when every peer is on break", () => {
    expect(pick(peers(), ["a", "b"])).toBe("Waiting");
    expect(pick(peers().slice(0, 1), ["a"])).toBe("Waiting");
    expect(authorFor(peers(), [], 1, new Set(), new Set(), new Map(), new Set(["a", "b"]))).toEqual(
      {
        _tag: "Waiting",
        walled: [],
        onBreak: ["a", "b"],
      },
    );
  });

  test("never steps up a level to get round a break", () => {
    const ladder = [
      rung("low", { level: 0, model: "acct-a/m" }),
      rung("high", { level: 1, model: "acct-b/m" }),
    ];
    expect(pick(ladder, ["low"])).toBe("Waiting");
  });

  test("a walled on-pace peer does not rescue a peer on break", () => {
    const choice = authorFor(peers(), [], 1, new Set(["b"]), new Set(), new Map(), new Set(["a"]));
    expect(choice).toEqual({ _tag: "Waiting", walled: ["b"], onBreak: ["a"] });
  });

  test("a break names the spent rungs the task would take first, and none above the break", () => {
    const ladder = [
      rung("low", { level: 0, model: "acct-a/m" }),
      rung("mid", { level: 1, model: "acct-b/m" }),
      rung("high", { level: 2, model: "acct-c/m" }),
    ];
    const walled = new Set(["low", "high"]);
    expect(authorFor(ladder, [], 1, walled, new Set(), new Map(), new Set(["mid"]))).toEqual({
      _tag: "Waiting",
      walled: ["low"],
      onBreak: ["mid"],
    });
  });
});
