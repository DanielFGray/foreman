/**
 * The stored schema's CHECK lists against the lists writers validate with.
 */
import { afterAll, expect, it, layer } from "@effect/vitest";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionAt } from "./connection.ts";
import { DEFECT_KINDS, OUTCOMES, WORK } from "./run-values.ts";

const dir = mkdtempSync(join(tmpdir(), "tasks-run-values-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * The quoted words of `CHECK (<column> IN (...))` in a table's stored SQL. Line
 * comments are dropped first: the defects list explains each kind in one.
 */
const checkList = (sql: string, column: string): ReadonlyArray<string> => {
  const code = sql.replaceAll(/--[^\n]*/g, "");
  const list = new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)`).exec(code)?.[1] ?? "";
  return [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
};

layer(connectionAt(join(dir, "tasks.db")))("the migrated store", (it) => {
  it.effect("a migrated store accepts exactly the run values writers validate with", () =>
    Effect.gen(function* () {
      yield* Effect.acquireUseRelease(
        Effect.sync(() => new Database(join(dir, "tasks.db"), { readonly: true })),
        (sqlite) =>
          Effect.sync(() => {
            const sqlOf = (table: string) =>
              sqlite
                .query<{ sql: string }, [string]>(`SELECT sql FROM sqlite_master WHERE name = ?`)
                .get(table)!.sql;
            expect(checkList(sqlOf("runs"), "work")).toEqual([...WORK]);
            expect(checkList(sqlOf("runs"), "outcome")).toEqual([...OUTCOMES]);
            expect(checkList(sqlOf("defects"), "kind")).toEqual([...DEFECT_KINDS]);
          }),
        (sqlite) => Effect.sync(() => sqlite.close()),
      );
    }),
  );
});
