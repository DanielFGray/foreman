import { describe, expect, test } from "@effect/vitest";
import { accountView, spendsAccount } from "./account.ts";
import {
  columnsOf,
  dropsOf,
  nextThinking,
  rungNameFor,
  thinkingWrite,
  type Candidate,
  type Card,
  type Column,
  type ModelBoard,
  type ModelEntry,
  type RungStatus,
  type Zone,
} from "./models-board.ts";

const rung = (name: string, level: number, enabled: boolean): RungStatus => ({
  rung: name,
  level,
  harness: "pi",
  model: `m/${name}`,
  thinking: "low",
  enabled,
  state: enabled ? "proven" : "disabled",
  author: true,
  slices: 0,
  succeeded: 0,
  avgRounds: null,
  account: keyOf("p"),
});

/** A model on a key of `provider`, an account foreman has no name for. */
const keyOf = (provider: string) =>
  accountView(spendsAccount({ vendor: "other", provider, login: "key" }));

const model = (id: string, provider: string, over: Partial<ModelEntry> = {}): ModelEntry => ({
  model: id,
  harness: "pi",
  provider,
  modelsDev: null,
  retired: false,
  account: keyOf(provider),
  ...over,
});

// Levels 1 and 4 hold enabled rungs; level 2 holds a disabled one, level 3
// nothing. `free` is a model nothing names; `old` is retired.
const board: ModelBoard = {
  rungs: [rung("a", 1, true), rung("b", 1, true), rung("off", 2, false), rung("c", 4, true)],
  models: [
    model("m/a", "p"),
    model("m/off", "p"),
    model("m/rev", "q"),
    model("free", "q"),
    model("old", "q", { retired: true }),
  ],
  reviewers: [
    { name: "rev", model: "m/rev", harness: "pi", thinking: "high", account: keyOf("q") },
  ],
};
const columns = columnsOf(board);

const cardIn = (cols: ReadonlyArray<Column>, key: string): Card => {
  const found = cols.flatMap((column) => column.cards).find((one) => one.key === key);
  if (found === undefined) throw new Error(`no card ${key}`);
  return found;
};
const drop = (key: string, zone: Zone, cols = columns, on = board) =>
  dropsOf(cardIn(cols, key), cols, on).find(
    (one) => JSON.stringify(one.zone) === JSON.stringify(zone),
  )?.writes;
const zonesOf = (key: string) =>
  dropsOf(cardIn(columns, key), columns, board).map((one) => one.zone);

test("a column per level with an enabled rung, then Reviewers, then Available", () => {
  expect(columns.map((column) => [column.label, column.cards.map((one) => one.name)])).toEqual([
    ["Level 1", ["a", "b"]],
    ["Level 2", ["c"]],
    ["Reviewers", ["rev"]],
    ["Available", ["off", "free"]],
  ]);
});

test("an enabled rung joins another level, or takes a level of its own in a gap", () => {
  expect(drop("rung:a", { kind: "column", key: "level:4" })).toEqual([
    { _tag: "LadderLevel", rung: "a", level: 4 },
  ]);
  expect(drop("rung:a", { kind: "gap", at: 0 })).toEqual([
    { _tag: "LadderMove", rung: "a", place: { _tag: "Below", rung: "b" } },
  ]);
  expect(drop("rung:a", { kind: "gap", at: 1 })).toEqual([
    { _tag: "LadderMove", rung: "a", place: { _tag: "Below", rung: "c" } },
  ]);
  expect(drop("rung:a", { kind: "gap", at: 2 })).toEqual([
    { _tag: "LadderMove", rung: "a", place: { _tag: "Above", rung: "c" } },
  ]);
});

test("a rung alone in its level has no drop on its own column or the gaps beside it", () => {
  const zones = zonesOf("rung:c");
  expect(zones).toContainEqual({ kind: "gap", at: 0 });
  expect(zones).not.toContainEqual({ kind: "gap", at: 1 });
  expect(zones).not.toContainEqual({ kind: "gap", at: 2 });
  expect(zones).not.toContainEqual({ kind: "column", key: "level:4" });
  expect(drop("rung:c", { kind: "gap", at: 0 })).toEqual([
    { _tag: "LadderMove", rung: "c", place: { _tag: "Below", rung: "a" } },
  ]);
});

test("a rung that shares its level can leave it on either side, naming a peer", () => {
  expect(drop("rung:b", { kind: "gap", at: 0 })).toEqual([
    { _tag: "LadderMove", rung: "b", place: { _tag: "Below", rung: "a" } },
  ]);
  expect(drop("rung:b", { kind: "gap", at: 1 })).toEqual([
    { _tag: "LadderMove", rung: "b", place: { _tag: "Below", rung: "c" } },
  ]);
  expect(zonesOf("rung:b")).not.toContainEqual({ kind: "column", key: "level:1" });
});

test("a disabled rung is moved first and enabled last", () => {
  expect(drop("rung:off", { kind: "column", key: "level:1" })).toEqual([
    { _tag: "LadderLevel", rung: "off", level: 1 },
    { _tag: "LadderEnable", rung: "off" },
  ]);
  expect(drop("rung:off", { kind: "gap", at: 1 })).toEqual([
    { _tag: "LadderMove", rung: "off", place: { _tag: "Below", rung: "c" } },
    { _tag: "LadderEnable", rung: "off" },
  ]);
  expect(drop("rung:off", { kind: "column", key: "available" })).toBeUndefined();
});

test("an enabled rung dropped on Available is disabled", () => {
  expect(drop("rung:a", { kind: "column", key: "available" })).toEqual([
    { _tag: "LadderDisable", rung: "a" },
  ]);
});

test("a model becomes a rung named after it, with no thinking level", () => {
  expect(drop("model:free", { kind: "column", key: "level:4" })).toEqual([
    { _tag: "LadderAdd", rung: "free", model: "free", place: { _tag: "Level", level: 4 } },
  ]);
  expect(drop("model:free", { kind: "gap", at: 2 })).toEqual([
    { _tag: "LadderAdd", rung: "free", model: "free", place: { _tag: "Above", rung: "c" } },
  ]);
});

test("a taken rung name gets the first free number after it", () => {
  expect(rungNameFor("x", [{ rung: "x" }, { rung: "x-2" }])).toBe("x-3");
  expect(rungNameFor("x", [{ rung: "y" }])).toBe("x");
});

test("with no enabled rung, the one gap is the bottom", () => {
  const empty: ModelBoard = {
    rungs: [rung("off", 2, false)],
    models: [model("free", "q")],
    reviewers: [],
  };
  const bare = columnsOf(empty);
  expect(
    dropsOf(cardIn(bare, "model:free"), bare, empty).filter((one) => one.zone.kind === "gap"),
  ).toEqual([
    {
      zone: { kind: "gap", at: 0 },
      writes: [{ _tag: "LadderAdd", rung: "free", model: "free", place: { _tag: "Bottom" } }],
    },
  ]);
});

test("Reviewers takes a rung or a model whose model reviews nothing, and gives a reviewer back", () => {
  expect(drop("rung:a", { kind: "column", key: "reviewers" })).toEqual([
    { _tag: "ReviewersAdd", model: "m/a", thinking: "low" },
  ]);
  expect(drop("model:free", { kind: "column", key: "reviewers" })).toEqual([
    { _tag: "ReviewersAdd", model: "free", thinking: null },
  ]);
  expect(drop("reviewer:rev", { kind: "column", key: "available" })).toEqual([
    { _tag: "ReviewersRemove", name: "rev" },
  ]);
  expect(zonesOf("reviewer:rev")).toEqual([{ kind: "column", key: "available" }]);
});

test("a click steps the thinking level none, low, medium, high, none", () => {
  expect([null, "low", "medium", "high", "max"].map(nextThinking)).toEqual([
    "low",
    "medium",
    "high",
    null,
    null,
  ]);
  expect(thinkingWrite(cardIn(columns, "rung:a"))).toEqual({
    _tag: "LadderThinking",
    rung: "a",
    thinking: "medium",
  });
  expect(thinkingWrite(cardIn(columns, "reviewer:rev"))).toEqual({
    _tag: "ReviewersThinking",
    name: "rev",
    thinking: null,
  });
  expect(thinkingWrite(cardIn(columns, "model:free"))).toBeUndefined();
});

test("Available groups its cards by provider, a disabled rung under its model's", () => {
  const available = columns.find((column) => column.kind === "available");
  expect(
    available?.kind === "available" &&
      available.groups.map((group) => [group.label, group.cards.map((one) => one.name)]),
  ).toEqual([
    ["p", ["off"]],
    ["q", ["free"]],
  ]);
});

describe("catalog candidates", () => {
  const candidate: Candidate = {
    model: "x/new",
    harness: "opencode",
    provider: "x",
    pool: "X Pool",
    modelsDev: "x/new",
    name: "New",
  };
  const cols = columnsOf(board, [candidate, { ...candidate, model: "free" }]);
  const available = cols.find((column) => column.kind === "available");

  test("Available lists a candidate once, grouped by its provider, and skips one the registry has", () => {
    expect(available?.cards.map((one) => one.name)).toEqual(["off", "free", "New"]);
    expect(available?.kind === "available" && available.groups.map((group) => group.label)).toEqual(
      ["p", "q", "x"],
    );
  });

  test("a drop on a level registers the candidate before it adds the rung", () => {
    expect(drop("model:x/new", { kind: "column", key: "level:1" }, cols)).toEqual([
      {
        _tag: "ModelsAdd",
        model: "x/new",
        harness: "opencode",
        provider: "x",
        pool: "X Pool",
        modelsDev: "x/new",
      },
      { _tag: "LadderAdd", rung: "x/new", model: "x/new", place: { _tag: "Level", level: 1 } },
    ]);
  });

  test("a drop on Reviewers registers it first too", () => {
    expect(
      drop("model:x/new", { kind: "column", key: "reviewers" }, cols)?.map((one) => one._tag),
    ).toEqual(["ModelsAdd", "ReviewersAdd"]);
  });
});

describe("one model in several harnesses", () => {
  const route = (harness: string, id: string) =>
    model(id, "anthropic", { harness, modelsDev: "anthropic/sonnet" });
  const two: ModelBoard = {
    rungs: [rung("x", 1, true)],
    reviewers: [],
    models: [route("claude", "sonnet"), route("opencode", "anthropic/sonnet")],
  };

  test("is one card, on its first route", () => {
    const card = cardIn(columnsOf(two), "model:anthropic/sonnet");
    expect(card.kind === "model" && [card.harness, card.model, card.routes.length]).toEqual([
      "claude",
      "sonnet",
      2,
    ]);
  });

  test("a pick shows another route, and a drop adds that route's model", () => {
    const cols = columnsOf(two, [], new Map([["anthropic/sonnet", 1]]));
    const card = cardIn(cols, "model:anthropic/sonnet");
    expect(card.kind === "model" && [card.harness, card.model]).toEqual([
      "opencode",
      "anthropic/sonnet",
    ]);
    expect(drop("model:anthropic/sonnet", { kind: "column", key: "reviewers" }, cols, two)).toEqual(
      [{ _tag: "ReviewersAdd", model: "anthropic/sonnet", thinking: null }],
    );
  });
});
