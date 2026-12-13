import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { Runs } from "tasks";
import { SqlClient } from "effect/sql";
import {
  addAlias,
  addRow,
  moveRow,
  parseRows,
  readLadder,
  readReviewers,
  readRows,
  renderRows,
  writeRows,
} from "./registry.ts";
import { accountsOf, seatsOn } from "./ladder.ts";
import { spendsName } from "./account.ts";
import { withStore } from "./scratch-store.ts";

const rig = readFileSync(join(import.meta.dir, "..", "e2e", "registry.sql"), "utf8");

describe("the registry ladder", () => {
  test("a seat spends the account its harness's login holds, whatever the model's catalog provider", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // The catalog names the model's maker; only the codex login says which
        // account a codex run spends.
        yield* sql`INSERT INTO pools(pool, harness, provider_default) VALUES ('GPT', 'codex', 'openai')`;
        yield* sql`INSERT INTO models(model, provider, pool, harness, limit_scope)
          VALUES ('bare', 'openai', 'GPT', 'codex', 'pool')`;
        yield* sql`UPDATE ladder SET model = 'bare' WHERE rung = 'cheap'`;
        yield* sql`INSERT INTO reviewers(reviewer, model) VALUES ('check', 'bare')`;
        const ladder = yield* readLadder;
        const reviewers = yield* readReviewers;
        expect(accountsOf(ladder, reviewers).map(spendsName)).toEqual([
          "openai subscription",
          "opencode zen",
        ]);
        expect(seatsOn(ladder, "openai subscription")).toEqual(["cheap"]);
        expect(seatsOn(reviewers, "openai subscription")).toEqual(["check"]);
      }),
    ));

  test("reads rungs cheapest first with the model's harness and the rung's thinking level", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const ladder = yield* readLadder;
        expect(ladder.map((rung) => rung.name)).toEqual(["cheap", "strong", "promo"]);
        expect(ladder[0]).toMatchObject({ harness: "opencode", thinking: "medium" });
      }),
    ));

  test("a rung whose model is retired reads as disabled, so dispatch never picks it", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE models SET retired = 1 WHERE model = 'opencode/deepseek-v4-pro'`;
        const ladder = yield* readLadder;
        expect(ladder.map((rung) => [rung.name, rung.enabled])).toEqual([
          ["cheap", false],
          ["strong", true],
          ["promo", true],
        ]);
      }),
    ));

  test("an unmetered flag round-trips through the store, true and false", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const ladder = yield* readLadder;
        expect(ladder.find((rung) => rung.name === "promo")?.unmetered).toBe(true);
        expect(ladder.find((rung) => rung.name === "cheap")?.unmetered).toBe(false);

        const rows = yield* readRows;
        yield* writeRows(rows.map((row) => ({ ...row, unmetered: row.rung === "cheap" })));
        const flipped = yield* readLadder;
        expect(flipped.find((rung) => rung.name === "cheap")?.unmetered).toBe(true);
        expect(flipped.find((rung) => rung.name === "promo")?.unmetered).toBe(false);
      }),
    ));

  test("an edit round-trips through its text, and moving a block re-ranks it", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const rows = parseRows(renderRows(yield* readRows));
        const [first, ...rest] = rows;
        // Levels order the ladder before the text does, so a block moved to
        // another level must also be given that level.
        yield* writeRows([...rest, { ...first!, level: 4 }]);
        const after = yield* readRows;
        expect(after.map((row) => row.rung)).toEqual(["strong", "promo", "cheap"]);
        expect(after[1]?.unmetered).toBe(true);
      }),
    ));

  test("an edit keeps each rung's thinking level, and an absent one stays absent", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const [cheap, strong, promo] = yield* readRows;
        yield* writeRows([cheap!, { ...strong!, thinking: "high" }, { ...promo!, thinking: null }]);
        const text = renderRows(yield* readRows);
        expect(text).not.toMatch(/"promo".*thinking/);
        yield* writeRows(parseRows(text));
        expect((yield* readRows).map((row) => [row.rung, row.thinking])).toEqual([
          ["cheap", "medium"],
          ["strong", "high"],
          ["promo", null],
        ]);
      }),
    ));

  test("a new rung goes in at its place, not on top of the ladder", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const [cheap] = yield* readRows;
        const row = { ...cheap!, rung: "new" };
        yield* addRow(row, { _tag: "Bottom" });
        expect((yield* readRows).map((r) => r.rung)).toEqual(["new", "cheap", "strong", "promo"]);
        yield* addRow({ ...row, rung: "mid" }, { _tag: "Above", rung: "cheap" });
        yield* addRow({ ...row, rung: "low" }, { _tag: "Below", rung: "promo" });
        expect((yield* readRows).map((r) => r.rung)).toEqual([
          "new",
          "cheap",
          "mid",
          "strong",
          "low",
          "promo",
        ]);
        expect((yield* Effect.flip(addRow(row, { _tag: "Bottom" }))).detail).toMatch(
          /already on the ladder/,
        );
        expect(
          (yield* Effect.flip(addRow({ ...row, rung: "x" }, { _tag: "Above", rung: "nope" })))
            .detail,
        ).toMatch(/no rung nope/);
      }),
    ));

  test("a rung added into a level joins its rungs, last in rank, and moves no level", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const before = yield* readRows;
        const [cheap, strong] = before;
        yield* addRow({ ...cheap!, rung: "peer" }, { _tag: "Level", level: strong!.level });
        const after = yield* readRows;
        expect(after.map((r) => [r.rung, r.level])).toEqual([
          ...before.slice(0, 2).map((r) => [r.rung, r.level]),
          ["peer", strong!.level],
          ...before.slice(2).map((r) => [r.rung, r.level]),
        ]);
      }),
    ));

  test("a moved rung keeps its row and takes its new place", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const before = yield* readRows;
        yield* moveRow("cheap", { _tag: "Above", rung: "promo" });
        const after = yield* readRows;
        expect(after.map((r) => r.rung)).toEqual(["strong", "promo", "cheap"]);
        expect(after[2]).toEqual({ ...before[0]!, level: 4 });
        yield* moveRow("cheap", { _tag: "Bottom" });
        expect((yield* readRows).map((r) => r.rung)).toEqual(["cheap", "strong", "promo"]);
        expect(
          (yield* Effect.flip(moveRow("cheap", { _tag: "Below", rung: "cheap" }))).detail,
        ).toMatch(/next to itself/);
        expect((yield* Effect.flip(moveRow("nope", { _tag: "Bottom" }))).detail).toMatch(
          /no rung nope/,
        );
      }),
    ));

  test("a bad edit changes nothing", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const rows = yield* readRows;
        expect(
          (yield* Effect.flip(writeRows([{ ...rows[0]!, model: "no/such-model" }]))).detail,
        ).toMatch(/no row in the models table/);
        expect(
          (yield* Effect.flip(writeRows(rows.map((row) => ({ ...row, enabled: false }))))).detail,
        ).toMatch(/every rung is disabled/);
        expect((yield* Effect.flip(writeRows([rows[0]!, rows[0]!]))).detail).toMatch(
          /appears twice/,
        );
        expect((yield* readRows).map((row) => row.rung)).toEqual(["cheap", "strong", "promo"]);
      }),
    ));

  test("a write that fails part way leaves the ladder as it was", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const rows = yield* readRows;
        // Validation passes; the second insert then violates NOT NULL on the rung.
        const broken = [rows[0]!, { ...rows[1]!, rung: null as unknown as string }];
        yield* Effect.flip(writeRows(broken));
        expect((yield* readRows).map((row) => row.rung)).toEqual(["cheap", "strong", "promo"]);
      }),
    ));
});

describe("model aliases", () => {
  const spelling = "opencode/sonnet-5.5";
  const target = "opencode/claude-sonnet-5";

  test("files the runs of a spelling under the model, keeps the spelling, and folds its row", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runs = yield* Runs;
        yield* sql`INSERT INTO models(model, provider, pool, harness, limit_scope)
          VALUES (${spelling}, 'opencode', 'OpenCode Zen', 'opencode', 'pool')`;
        yield* runs.openRun({
          project: "p",
          task: "ts-1",
          slice: "a slice",
          kind: "opencode",
          pool: "OpenCode Zen",
          model: spelling,
          rung: "strong",
          node: "author",
          work: "build",
        });
        const rewritten = yield* addAlias(spelling, target);
        const filed = yield* sql`SELECT model, raw_model FROM runs`;
        const listed = yield* sql`SELECT model FROM models WHERE model = ${spelling}`;
        expect(rewritten).toBe(1);
        expect(filed).toEqual([{ model: target, raw_model: spelling }]);
        expect(listed).toEqual([]);
      }),
    ));

  test("refuses a spelling a rung still launches, an unlisted target, and itself", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const onRung = yield* Effect.flip(addAlias("opencode/deepseek-v4-pro", target));
        expect(onRung.detail).toMatch(/still the model of cheap/);
        const unlisted = yield* Effect.flip(addAlias("x", "no-such-model"));
        expect(unlisted.detail).toMatch(/no row in the models table/);
        const same = yield* Effect.flip(addAlias("x", "x"));
        expect(same.detail).toMatch(/itself/);
      }),
    ));
});
