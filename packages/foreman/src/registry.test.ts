import { describe, expect, it } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { Runs } from "tasks";
import { SqlClient } from "effect/sql";
import {
  addAlias,
  addModel,
  addRow,
  seatsNamed,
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

const rig = readFileSync(join(import.meta.dirname, "..", "e2e", "registry.sql"), "utf8");

describe("the registry ladder", () => {
  it.live(
    "a seat spends the account its harness's login holds, whatever the model's catalog provider",
    () =>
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
      ),
  );

  it.live("reads rungs cheapest first with the model's harness and the rung's thinking level", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const ladder = yield* readLadder;
        expect(ladder.map((rung) => rung.name)).toEqual(["cheap", "strong", "promo"]);
        expect(ladder[0]).toMatchObject({ harness: "opencode", thinking: "medium" });
      }),
    ),
  );

  it.live("a rung whose model is retired reads as disabled, so dispatch never picks it", () =>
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
    ),
  );

  it.live("an unmetered flag round-trips through the store, true and false", () =>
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
    ),
  );

  it.live("an edit round-trips through its text, and moving a block re-ranks it", () =>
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
    ),
  );

  it.live("an edit keeps each rung's thinking level, and an absent one stays absent", () =>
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
    ),
  );

  it.live("a new rung goes in at its place, not on top of the ladder", () =>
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
    ),
  );

  it.live("a rung added into a level joins its rungs, last in rank, and moves no level", () =>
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
    ),
  );

  it.live("a moved rung keeps its row and takes its new place", () =>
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
    ),
  );

  it.live("a bad edit changes nothing", () =>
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
    ),
  );

  it.live("a write that fails part way leaves the ladder as it was", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const rows = yield* readRows;
        // Validation passes; the second insert then violates NOT NULL on the rung.
        const broken = [rows[0]!, { ...rows[1]!, rung: null as unknown as string }];
        yield* Effect.flip(writeRows(broken));
        expect((yield* readRows).map((row) => row.rung)).toEqual(["cheap", "strong", "promo"]);
      }),
    ),
  );
});

describe("model aliases", () => {
  const spelling = "opencode/sonnet-5.5";
  const target = "opencode/claude-sonnet-5";

  it.live(
    "files the runs of a spelling under the model, keeps the spelling, and folds its row",
    () =>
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
          expect(rewritten.rewritten).toBe(1);
          expect(filed).toEqual([{ model: target, raw_model: spelling }]);
          expect(listed).toEqual([]);
        }),
      ),
  );

  it.live("refuses a spelling a rung still launches, an unlisted target, and itself", () =>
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
    ),
  );

  const listed = (sql: SqlClient.SqlClient, model: string, over = "") =>
    sql.unsafe(`INSERT INTO models(model, provider, pool, harness, limit_scope${over ? ", models_dev" : ""})
      VALUES ('${model}', 'opencode', 'OpenCode Zen', 'opencode', 'pool'${over ? `, '${over}'` : ""})`);

  it.live(
    "an alias answers for the model it spells, so a terminal launched under it still resolves",
    () =>
      withStore(
        rig,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* listed(sql, spelling);
          yield* addAlias(spelling, target);
          const seats = yield* seatsNamed(spelling);
          expect(seats).toEqual(yield* seatsNamed(target));
          expect(seats).toEqual([{ harness: "opencode", pool: "OpenCode Zen" }]);
        }),
      ),
  );

  it.live("carries the catalog identity, notes and price the target lacks, and says so", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* listed(sql, spelling, "anthropic/claude-sonnet-5-5");
        yield* sql`UPDATE models SET notes = 'kept' WHERE model = ${spelling}`;
        yield* sql`INSERT INTO prices(model, source, input, output) VALUES (${spelling}, 'anthropic/claude-sonnet-5-5', 3, 15)`;
        const moved = yield* addAlias(spelling, target);
        const row = yield* sql`SELECT models_dev, notes FROM models WHERE model = ${target}`;
        const priced = yield* sql`SELECT model FROM prices`;
        expect(row).toEqual([{ models_dev: "anthropic/claude-sonnet-5-5", notes: "kept" }]);
        expect(priced).toEqual([{ model: target }]);
        expect(moved.carried.join("; ")).toMatch(/catalog identity.*notes.*price/);
      }),
    ),
  );

  it.live("refuses two different catalog identities or prices, and changes nothing", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* listed(sql, spelling, "anthropic/a");
        yield* sql`UPDATE models SET models_dev = 'anthropic/b' WHERE model = ${target}`;
        const clash = yield* Effect.flip(addAlias(spelling, target));
        expect(clash.detail).toMatch(/clear one before aliasing/);
        yield* sql`UPDATE models SET models_dev = 'anthropic/a' WHERE model = ${target}`;
        yield* sql`INSERT INTO prices(model, source, input, output) VALUES (${spelling}, 's', 1, 2), (${target}, 's', 3, 4)`;
        const priceClash = yield* Effect.flip(addAlias(spelling, target));
        expect(priceClash.detail).toMatch(/prices differ/);
        expect(yield* sql`SELECT model FROM aliases`).toEqual([]);
        expect((yield* sql`SELECT model FROM models WHERE model = ${spelling}`).length).toBe(1);
      }),
    ),
  );

  it.live("a name is a model or an alias, never both", () =>
    withStore(
      rig,
      Effect.gen(function* () {
        yield* addAlias("sonnet-x", target);
        const refused = yield* Effect.flip(
          addModel({
            model: "sonnet-x",
            harness: "opencode",
            provider: "opencode",
            pool: "OpenCode Zen",
            limitScope: "pool",
            modelsDev: Option.none(),
          }),
        );
        expect(refused.detail).toMatch(/alias of opencode\/claude-sonnet-5/);
      }),
    ),
  );

  it.live(
    "one model reached through two harnesses: an alias in one harness does not claim the name in another",
    () =>
      withStore(
        rig,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const runs = yield* Runs;
          yield* addModel({
            model: "opus",
            harness: "claude",
            provider: "anthropic",
            pool: "Claude Max",
            limitScope: "pool",
            modelsDev: Option.none(),
          });
          yield* addAlias("claude-opus-5-5", "opus");
          yield* addModel({
            model: "claude-opus-5-5",
            harness: "antigravity",
            provider: "google",
            pool: "Google AI Pro Claude",
            limitScope: "pool",
            modelsDev: Option.some("anthropic/claude-opus-5-5"),
          });
          // The alias answers for claude's opus; antigravity's row of the same name is its own seat.
          const seats = [...(yield* seatsNamed("claude-opus-5-5"))].sort((a, b) =>
            a.harness.localeCompare(b.harness),
          );
          expect(seats).toEqual([
            { harness: "antigravity", pool: "Google AI Pro Claude" },
            { harness: "claude", pool: "Claude Max" },
          ]);
          for (const kind of ["claude", "antigravity"]) {
            yield* runs.openRun({
              project: "p",
              task: `ts-${kind}`,
              slice: "a slice",
              kind,
              pool: kind === "claude" ? "Claude Max" : "Google AI Pro Claude",
              model: "claude-opus-5-5",
              node: "author",
              work: "build",
            });
          }
          const filed = yield* sql`SELECT kind, model, raw_model FROM runs ORDER BY kind`;
          expect(filed).toEqual([
            { kind: "antigravity", model: "claude-opus-5-5", raw_model: null },
            { kind: "claude", model: "opus", raw_model: "claude-opus-5-5" },
          ]);
        }),
      ),
  );
});
