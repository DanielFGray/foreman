/**
 * Behaviour of the in-process `Tasks` store.
 */
import { afterAll, describe, expect, it, layer } from "@effect/vitest";
import { Database } from "bun:sqlite";
import { Context, Effect, Layer, Option } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionAt } from "./connection.ts";
import { Tasks } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "tasks-store-"));
const file = join(dir, "tasks.db");

/** Runs `use` with a read-only handle on `path`; the handle closes when `use` ends. */
const withReadonly = <A, E>(path: string, use: (sqlite: Database) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Database(path, { readonly: true })),
    use,
    (sqlite) => Effect.sync(() => sqlite.close()),
  );

/** Runs `use` with a new directory, which is removed when `use` ends. */
const withTempDir = <A, E>(use: (made: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "tasks-schema-"))),
    use,
    (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
  );

/** The ids of the items the seed adds, by the role each plays in the tests. */
interface SeededIds {
  readonly epic: string;
  readonly first: string;
  readonly second: string;
  readonly blocked: string;
  readonly other: string;
  readonly working: string;
}

class SeedIds extends Context.Service<SeedIds, SeededIds>()("SeedIds") {}

/**
 * The store with its seed items. The seed runs once when the layer is built;
 * the tests share it in order, so a write in one test is visible to the next.
 */
const SeededStore = Layer.effect(
  SeedIds,
  Effect.gen(function* () {
    const tasks = yield* Tasks;
    const epic = yield* tasks.add({ title: "Epic", project: "demo", type: "epic" });
    const first = yield* tasks.add({ title: "First", project: "demo", parent: epic, priority: 1 });
    const second = yield* tasks.add({
      title: "Second",
      project: "demo",
      parent: epic,
      labels: ["bug"],
    });
    const blocked = yield* tasks.add({ title: "Blocked", project: "demo", priority: 1 });
    yield* tasks.block(first, blocked);
    yield* tasks.add({ title: "Question", project: "demo", labels: ["question"] });
    const other = yield* tasks.add({
      title: "Other project",
      project: "elsewhere",
      labels: ["feature"],
    });
    const working = yield* tasks.add({ title: "Working", project: "demo" });
    yield* tasks.send(working, "start");
    yield* tasks.label(working, "by:cheap");
    yield* tasks.log(working, "started on cheap");
    yield* tasks.add({ title: "Draft", project: "demo", status: "draft" });
    return SeedIds.of({ epic, first, second, blocked, other, working });
  }),
).pipe(Layer.provideMerge(Tasks.layerAt(file)));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

layer(SeededStore)("the seeded store", (it) => {
  describe("reads", () => {
    it.effect("ready returns unblocked open work, ranked", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        for (const project of ["demo", "elsewhere"]) {
          const ready = yield* tasks.ready(project);
          expect(ready.length).toBeGreaterThan(0);
          expect(ready.every((item) => item.project === project)).toBe(true);
          expect(ready.every((item) => item.status === "open")).toBe(true);
        }
        const demo = yield* tasks.ready("demo");
        // Priority leads: a priority-1 task outranks a priority-2 bug of the same
        // age, because the credits together stay below one priority band.
        expect(demo.map((item) => item.id)).toEqual([ids.first, ids.second]);
      }),
    );

    it.effect(
      "blocked answers by ready's rule: an epic whose children all closed blocks nothing",
      () =>
        Effect.gen(function* () {
          const tasks = yield* Tasks;
          const epic = yield* tasks.add({ title: "Gate", project: "gated", type: "epic" });
          const child = yield* tasks.add({ title: "Gate child", project: "gated", parent: epic });
          const waiter = yield* tasks.add({ title: "Waiter", project: "gated" });
          expect(yield* tasks.blocked(waiter)).toBe(false);
          yield* tasks.block(epic, waiter);
          expect(yield* tasks.blocked(waiter)).toBe(true);
          expect((yield* tasks.ready("gated")).map((item) => item.id)).toEqual([child]);
          yield* tasks.send(child, "done");
          expect(yield* tasks.blocked(waiter)).toBe(false);
          expect((yield* tasks.ready("gated")).map((item) => item.id)).toEqual([waiter]);
        }),
    );

    it.effect("get returns status, labels, parent; dependencies and logs sit beside it", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        const actual = yield* Effect.all({
          item: tasks.get(ids.working),
          dependencies: tasks.dependencies(ids.blocked),
          logs: tasks.logs(ids.working),
        });
        expect(Option.isSome(actual.item)).toBe(true);
        if (Option.isNone(actual.item)) return;
        expect(actual.item.value.status).toBe("in_progress");
        expect(actual.item.value.labels).toEqual(["by:cheap"]);
        expect(actual.item.value.parent).toEqual(Option.none());
        expect(actual.dependencies).toEqual([ids.first]);
        expect(actual.logs.map((entry) => entry.message)).toEqual(["started on cheap"]);
      }),
    );

    it.effect("list narrows by project, status, parent and type", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        const cases = [
          { project: "demo" },
          { status: "in_progress" as const },
          { parent: ids.epic },
          { project: "demo", type: "task" as const, status: "open" as const },
        ];
        for (const filter of cases) {
          const items = yield* tasks.list(filter);
          expect(items.length).toBeGreaterThan(0);
          if ("project" in filter)
            expect(items.every((item) => item.project === filter.project)).toBe(true);
          if ("status" in filter)
            expect(items.every((item) => item.status === filter.status)).toBe(true);
          if ("parent" in filter)
            expect(
              items.every((item) => Option.getOrUndefined(item.parent) === filter.parent),
            ).toBe(true);
          if ("type" in filter) expect(items.every((item) => item.type === filter.type)).toBe(true);
        }
      }),
    );
  });

  describe("writes", () => {
    it.effect("start, open and done move status", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        yield* tasks.send(ids.first, "start");
        yield* tasks.send(ids.first, "open");
        yield* tasks.send(ids.second, "done");
        const first = yield* tasks.get(ids.first);
        const second = yield* tasks.get(ids.second);
        expect(Option.getOrThrow(first).status).toBe("open");
        expect(Option.getOrThrow(second).status).toBe("done");
      }),
    );

    it.effect("closedAt is set by a move into done or canceled and cleared on reopen", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const add = (status: "open" | "done") =>
          tasks.add({ title: `closure ${status}`, project: "closures", status });
        const closedAt = (id: string) =>
          tasks.require(id).pipe(Effect.map((item) => item.closedAt));
        const done = yield* add("open");
        const canceled = yield* add("open");
        expect(yield* closedAt(done)).toEqual(Option.none());
        yield* tasks.send(done, "done");
        yield* tasks.send(canceled, "cancel");
        expect(Option.isSome(yield* closedAt(done))).toBe(true);
        expect(Option.isSome(yield* closedAt(canceled))).toBe(true);
        yield* tasks.send(done, "open");
        expect(yield* closedAt(done)).toEqual(Option.none());
        expect(Option.isSome(yield* closedAt(yield* add("done")))).toBe(true);
      }),
    );

    it.effect("label and unlabel create the label in the item's project", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        yield* tasks.label(ids.other, "failed-by:cheap");
        yield* tasks.label(ids.first, "failed-by:cheap");
        yield* tasks.unlabel(ids.working, "by:cheap");
        const other = yield* tasks.get(ids.other);
        const first = yield* tasks.get(ids.first);
        const working = yield* tasks.get(ids.working);
        expect(Option.getOrThrow(other).labels).toContain("failed-by:cheap");
        expect(Option.getOrThrow(first).labels).toContain("failed-by:cheap");
        expect(Option.getOrThrow(working).labels).not.toContain("by:cheap");
      }),
    );

    it.effect("add inserts the item, its labels and its project", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        const id = yield* tasks.add({
          title: "Added",
          project: "fresh",
          description: "body",
          priority: 1,
          parent: ids.epic,
          labels: ["bug"],
        });
        const item = Option.getOrThrow(yield* tasks.get(id));
        expect(item).toMatchObject({
          id,
          title: "Added",
          project: "fresh",
          description: "body",
          priority: 1,
          labels: ["bug"],
        });
        expect(item.parent).toEqual(Option.some(ids.epic));
        yield* withReadonly(file, (sqlite) =>
          Effect.sync(() => {
            expect(sqlite.query("SELECT name FROM projects WHERE name = 'fresh'").all()).toEqual([
              { name: "fresh" },
            ]);
          }),
        );
      }),
    );

    it.effect("log appends a line", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        yield* tasks.log(ids.first, "a line");
        const logs = yield* tasks.logs(ids.first);
        expect(logs.map((entry) => entry.message)).toContain("a line");
      }),
    );
  });

  describe("refusals", () => {
    it.effect("start from in_progress is refused", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        const refused = yield* tasks.send(ids.working, "start").pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "TaskError",
          detail: `cannot start an item that is in_progress; run tasks open ${ids.working}, then tasks start ${ids.working}`,
        });
      }),
    );

    it.effect("a refused move names the moves that reach it", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const proposed = yield* tasks.add({
          title: "Proposed",
          project: "demo",
          status: "proposed",
        });
        const refused = yield* tasks.send(proposed, "done").pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "TaskError",
          detail: `cannot done an item that is proposed; run tasks open ${proposed}, then tasks done ${proposed}`,
        });
      }),
    );

    it.effect("an epic's refused move names no route, since its status is derived", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        const refused = yield* tasks.send(ids.epic, "start").pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "TaskError",
          detail:
            "epic status is derived from children; only 'done' and 'canceled' can be set manually (to force-close)",
        });
      }),
    );

    it.effect("an open question under a draft epic leaves the epic a draft", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const epic = yield* tasks.add({ title: "Scoping", project: "demo", type: "epic" });
        yield* tasks.add({ title: "Sketch", project: "demo", parent: epic, status: "draft" });
        yield* tasks.add({ title: "Which?", project: "demo", parent: epic, labels: ["question"] });
        const item = yield* tasks.get(epic);
        expect(Option.map(item, (found) => found.status)).toEqual(Option.some("draft"));
      }),
    );

    it.effect("list by status finds an epic by its derived status, not its stored one", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const epic = yield* tasks.add({ title: "Drafting", project: "listing", type: "epic" });
        yield* tasks.add({ title: "Sketch", project: "listing", parent: epic, status: "draft" });
        const listed = yield* tasks.list({ project: "listing", status: "draft" });
        expect(listed.map((item) => item.id).toSorted()).toContain(epic);
        expect(listed.every((item) => item.status === "draft")).toBe(true);
      }),
    );

    it.effect("an epic's status is derived, so only done and cancel set it", () =>
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const ids = yield* SeedIds;
        const refused = yield* tasks.send(ids.epic, "start").pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "TaskError",
          detail: expect.stringContaining("epic status is derived from children"),
        });
      }),
    );
  });
});

describe("the migrator", () => {
  it.effect("creates the task tables on an empty file", () =>
    withTempDir((made) =>
      Effect.gen(function* () {
        const path = join(made, "fresh.db");
        yield* Effect.void.pipe(Effect.provide(connectionAt(path)));
        yield* withReadonly(path, (sqlite) =>
          Effect.sync(() => {
            const tables = sqlite
              .query<{ name: string }, []>(
                `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
              )
              .all()
              .map((row) => row.name);
            expect(tables).toContain("items");
            expect(tables).toContain("labels");
            expect(tables).toContain("logs");
            expect(tables).toContain("deps");
            expect(tables).toContain("projects");
          }),
        );
      }),
    ),
  );

  it.effect("dates the closed items of an older store at their last change", () =>
    withTempDir((made) =>
      Effect.gen(function* () {
        const path = join(made, "older.db");
        const before = new Database(path);
        before.exec(`
        CREATE TABLE items (id TEXT PRIMARY KEY, project TEXT NOT NULL, type TEXT NOT NULL,
          title TEXT NOT NULL, description TEXT, status TEXT NOT NULL, priority INTEGER,
          parent_id TEXT, created_at DATETIME, updated_at DATETIME, definition_of_done TEXT);
        INSERT INTO items (id, project, type, title, status, updated_at) VALUES
          ('ts-done', 'p', 'task', 'd', 'done', '2026-01-02 03:04:05'),
          ('ts-open', 'p', 'task', 'o', 'open', '2026-01-02 03:04:05');
      `);
        before.close();
        yield* Effect.void.pipe(Effect.provide(connectionAt(path)));
        yield* withReadonly(path, (sqlite) =>
          Effect.sync(() => {
            expect(sqlite.query("SELECT id, closed_at FROM items ORDER BY id").all()).toEqual([
              { id: "ts-done", closed_at: "2026-01-02 03:04:05" },
              { id: "ts-open", closed_at: null },
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("drops the learnings a store from prog holds", () =>
    withTempDir((made) =>
      Effect.gen(function* () {
        const path = join(made, "prog.db");
        const before = new Database(path);
        before.exec(`
        CREATE TABLE concepts (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        CREATE TABLE learnings (id TEXT PRIMARY KEY,
          task_id TEXT REFERENCES items(id) ON DELETE SET NULL,
          summary TEXT NOT NULL, detail TEXT);
        CREATE TABLE learning_concepts (learning_id TEXT REFERENCES learnings(id),
          concept_id TEXT REFERENCES concepts(id), PRIMARY KEY (learning_id, concept_id));
        CREATE TABLE learning_sources (id TEXT PRIMARY KEY,
          learning_id TEXT NOT NULL REFERENCES learnings(id) ON DELETE CASCADE, path TEXT NOT NULL);
        CREATE TABLE learning_relations (
          source_id TEXT NOT NULL REFERENCES learnings(id) ON DELETE CASCADE,
          target_id TEXT NOT NULL REFERENCES learnings(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, PRIMARY KEY (source_id, target_id, kind));
        CREATE VIRTUAL TABLE learnings_fts USING fts5(summary, detail,
          content='learnings', content_rowid='rowid');
        CREATE TRIGGER learnings_ai AFTER INSERT ON learnings BEGIN
          INSERT INTO learnings_fts(rowid, summary, detail) VALUES (NEW.rowid, NEW.summary, NEW.detail);
        END;
        INSERT INTO concepts VALUES ('c-1', 'store');
        INSERT INTO learnings VALUES ('l-1', NULL, 'a learning', NULL);
        INSERT INTO learnings VALUES ('l-2', NULL, 'a later learning', NULL);
        INSERT INTO learning_concepts VALUES ('l-1', 'c-1');
        INSERT INTO learning_sources VALUES ('s-1', 'l-1', 'src/a.ts');
        INSERT INTO learning_relations VALUES ('l-2', 'l-1', 'supersedes');
      `);
        before.close();
        yield* Effect.void.pipe(Effect.provide(connectionAt(path)));
        yield* withReadonly(path, (sqlite) =>
          Effect.sync(() => {
            const left = sqlite
              .query<{ name: string }, []>(
                `SELECT name FROM sqlite_master WHERE name LIKE '%learning%' OR name LIKE '%concept%'`,
              )
              .all();
            expect(left).toEqual([]);
          }),
        );
      }),
    ),
  );
});
