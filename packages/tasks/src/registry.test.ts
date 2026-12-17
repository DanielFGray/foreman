import { afterAll, describe, expect, it, layer } from "@effect/vitest";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionAt } from "./connection.ts";
import { importRegistry } from "./registry.ts";

const dir = mkdtempSync(join(tmpdir(), "tasks-registry-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
/**
 * A store of its own for each test. Each test imports or inserts rows, and the
 * assertions count those rows, so no test may see another's.
 */
const freshStore = () => Layer.suspend(() => connectionAt(join(dir, `store-${++files}.db`)));

/** A trials database layout with one model, two trials, and a defect. */
const herdFile = () => {
  const file = join(dir, `herd-${++files}.db`);
  const db = new Database(file);
  db.run(`CREATE TABLE providers (provider TEXT PRIMARY KEY, models_dev TEXT, note TEXT)`);
  db.run(
    `CREATE TABLE pools (pool TEXT PRIMARY KEY, harness TEXT NOT NULL, quota_cmd TEXT, provider_default TEXT NOT NULL, notes TEXT)`,
  );
  db.run(`CREATE TABLE pool_aliases (alias TEXT PRIMARY KEY, pool TEXT NOT NULL)`);
  db.run(`CREATE TABLE models (model TEXT PRIMARY KEY, provider TEXT NOT NULL, pool TEXT NOT NULL, harness TEXT NOT NULL,
    models_dev TEXT, tier TEXT NOT NULL, limit_scope TEXT NOT NULL, thinking TEXT NOT NULL DEFAULT 'medium',
    retired INTEGER NOT NULL DEFAULT 0, notes TEXT)`);
  db.run(`CREATE TABLE aliases (alias TEXT PRIMARY KEY, model TEXT NOT NULL)`);
  db.run(`CREATE TABLE ladder (rank INTEGER PRIMARY KEY, rung TEXT NOT NULL UNIQUE, model TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, provider TEXT, note TEXT, unmetered INTEGER NOT NULL DEFAULT 0)`);
  db.run(`CREATE TABLE prices (model TEXT PRIMARY KEY, source TEXT NOT NULL, input REAL, output REAL,
    cache_read REAL, cache_write REAL, fetched_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.run(`CREATE TABLE trials (id INTEGER PRIMARY KEY, closed_at TEXT NOT NULL DEFAULT (datetime('now')),
    project TEXT NOT NULL, task TEXT NOT NULL, slice TEXT NOT NULL, kind TEXT NOT NULL, pool TEXT NOT NULL,
    model TEXT NOT NULL, work TEXT NOT NULL, outcome TEXT NOT NULL, rounds INTEGER, report_accurate INTEGER,
    source TEXT NOT NULL DEFAULT 'live', evidence TEXT, notes TEXT, session TEXT, active_minutes REAL,
    input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, output_tokens INTEGER,
    reasoning_tokens INTEGER, actual_cost_usd REAL, size INTEGER)`);
  db.run(
    `CREATE TABLE defects (trial_id INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL)`,
  );
  db.run(`INSERT INTO pools VALUES ('Pool', 'pi', NULL, 'prov', NULL)`);
  db.run(
    `INSERT INTO models (model, provider, pool, harness, tier, limit_scope) VALUES ('m1', 'prov', 'Pool', 'pi', 'free', 'pool')`,
  );
  db.run(`INSERT INTO ladder (rank, rung, model) VALUES (1, 'cheap', 'm1')`);
  // A gap in ids must not stop a defect from finding its run.
  db.run(`INSERT INTO trials (id, project, task, slice, kind, pool, model, work, outcome)
    VALUES (3, 'p', 'ts-000001', 'one', 'pi', 'Pool', 'm1', 'build', 'committed'),
           (7, 'p', 'ts-000002', 'two', 'pi', 'Pool', 'm1', 'build', 'committed')`);
  db.run(`INSERT INTO defects VALUES (7, 'duplication', 'copied a helper')`);
  db.close();
  return file;
};

layer(freshStore(), { buildPerTest: true })("registry import", (it) => {
  describe("importRegistry", () => {
    it.effect("copies every table, keeping run ids so each defect still names its run", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const counts = yield* importRegistry(herdFile());
        expect(counts).toMatchObject({ models: 1, ladder: 1, runs: 2, defects: 1 });
        expect(yield* sql`SELECT r.slice FROM defects d JOIN runs r ON r.id = d.run_id`).toEqual([
          { slice: "two" },
        ]);
        expect(yield* sql`SELECT model, slices, succeeded, status FROM model_status`).toEqual([
          { model: "m1", slices: 2, succeeded: 2, status: "proven" },
        ]);
        expect(yield* sql`SELECT rung, thinking FROM ladder`).toEqual([
          { rung: "cheap", thinking: "medium" },
        ]);
      }),
    );

    it.effect("refuses a store that already holds registry rows", () =>
      Effect.gen(function* () {
        const herd = herdFile();
        yield* importRegistry(herd);
        const refused = yield* importRegistry(herd).pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "ImportError" });
      }),
    );
  });

  describe("runs", () => {
    it.effect("an open run counts in no summary until it closes", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* importRegistry(herdFile());
        yield* sql`INSERT INTO runs (project, task, slice, kind, pool, model, rung, work, started_at, closed_at)
          VALUES ('p', 'ts-000003', 'three', 'pi', 'Pool', 'm1', 'cheap', 'build', datetime('now'), NULL)`;
        expect(yield* sql`SELECT slices FROM model_summary`).toEqual([{ slices: 2 }]);
        expect(yield* sql`SELECT slices FROM model_status`).toEqual([{ slices: 2 }]);
      }),
    );

    it.effect("a run has an outcome exactly when it is closed", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const insert = (closedAt: string | null, outcome: string | null) =>
          sql`INSERT INTO runs (project, task, slice, kind, pool, model, work, closed_at, outcome)
            VALUES ('p', 't', 's', 'pi', 'Pool', 'm1', 'build', ${closedAt}, ${outcome})`;
        yield* insert(null, "committed").pipe(Effect.flip);
        yield* insert("2026-11-01 00:00:00", null).pipe(Effect.flip);
        yield* insert(null, null);
        yield* insert("2026-11-01 00:00:00", "dropped");
      }),
    );
  });
});
