import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { connectionAt, Runs } from "tasks";
import { addModel, addReviewer, Registry, writeRows } from "./registry.ts";
import type { Rung } from "./ladder.ts";
import type { Reviewer } from "./reviewers.ts";
import { routeOf, spendsAccount, spendsOf, type LoginReading, type Spends } from "./account.ts";
import { Logins, loginsOf } from "./logins.ts";
import { type Settings, settingsLayer } from "./config.ts";
import { Paths } from "./paths.ts";

/** The configuration a test world reads: its scratch config path holds no file, so every default. */
export const testSettingsLayer = settingsLayer.pipe(Layer.provide(Paths.layer));

/**
 * The logins a test's harnesses hold: every program signed in to its vendor's
 * subscription, and opencode connected to the providers the tests name. A
 * test that needs another login builds its own reading with `loginsOf`.
 */
export const testLogins = loginsOf({
  sole: [
    ["claude", spendsAccount({ vendor: "anthropic", login: "subscription" })],
    ["codex", spendsAccount({ vendor: "openai", login: "subscription" })],
    ["cursor", spendsAccount({ vendor: "cursor", login: "subscription" })],
  ],
  opencode: [
    ["opencode-go", "key"],
    ["opencode", "oauth"],
    ["openai", "oauth"],
    ["anthropic", "oauth"],
    ["github-copilot", "oauth"],
    ["openrouter", "key"],
  ],
});

/** The registry's login reading in tests: `testLogins`, with no program run. */
export const testLoginsLayer = Logins.layerFixed(testLogins);

/** The account a seat on `harness` running `model` spends under `testLogins`. */
export const spendsUnder = (harness: string, model?: string): Spends =>
  spendsOf(routeOf({ harness, model }), testLogins);

/**
 * A task store in a temporary file, for tests: the migration makes the schema,
 * so a test seeds rows and never restates a table.
 *
 * `layer` is one connection per use of the layer; `cleanup` removes the file.
 */
export const scratchStore = () => {
  const directory = mkdtempSync(join(tmpdir(), "foreman-store-"));
  const file = join(directory, "store.db");
  writeFileSync(file, migratedTemplate());
  return {
    file,
    layer: connectionAt(file),
    /** The connection with the registry over it, and the logins it reads. */
    registry: Registry.layerSql.pipe(
      Layer.provideMerge(connectionAt(file)),
      Layer.provideMerge(testLoginsLayer),
    ),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
};

/**
 * The bytes of an empty store, migrated once per process. Migrating a fresh
 * file waits on a disk sync per migration, about 100 ms; writing these bytes
 * takes about 2 ms, and opening the file runs no migration. The migrated file
 * is removed as soon as it is read: a test process ends without running exit
 * handlers, so a file kept for the whole run would be left behind.
 */
let template: Uint8Array | undefined;
const migratedTemplate = (): Uint8Array => {
  if (template === undefined) {
    const directory = mkdtempSync(join(tmpdir(), "foreman-template-"));
    try {
      const file = join(directory, "store.db");
      Effect.runSync(Effect.scoped(Layer.build(connectionAt(file))));
      template = readFileSync(file);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return template;
};

/**
 * Runs a SQL script of plain statements. A statement ends at a semicolon at the
 * end of a line, and a line starting with \`--\` is a comment.
 */
export const seed = (script: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const statements = script
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(/;\s*\n/)
      .map((statement) => statement.trim())
      .filter((statement) => statement !== "");
    yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), { discard: true });
  });

/** Runs `effect` on a fresh scratch store seeded with `script`, then removes the file. The run records and the registry are provided beside the connection. */
export const withStore = <A, E>(
  script: string,
  effect: Effect.Effect<A, E, SqlClient.SqlClient | Runs | Registry | Settings>,
): Promise<A> => {
  const store = scratchStore();
  return seed(script)
    .pipe(
      Effect.andThen(effect),
      Effect.provide(
        Layer.merge(
          Registry.layerSql.pipe(
            Layer.provideMerge(Runs.layerAt(store.file)),
            Layer.provide(testLoginsLayer),
          ),
          testSettingsLayer,
        ),
      ),
      Effect.runPromise,
    )
    .finally(store.cleanup);
};

/**
 * A layer holding the registry over a scratch store, seeded with these rungs
 * and reviewers through the registry's own writes. A tick reads its ladder
 * from this layer, so a test changes the ladder with the same writes a command
 * makes. Each model is filed under a pool named for its harness.
 *
 * The registry derives each seat's account from `logins`, as it would from the
 * programs' answers; a seat's own `spends` is not stored. The layer provides
 * those logins too, so a dispatcher built over it expires the same reading.
 *
 * The store's directory is removed when the layer's scope closes. Two seats
 * naming one model with different harnesses fail the build: the model row
 * holds one harness, so the second would be dropped without a word.
 */
export const registryOf = (
  rungs: ReadonlyArray<Rung>,
  reviewers: ReadonlyArray<Reviewer>,
  logins: LoginReading = testLogins,
) =>
  Layer.unwrap(
    Effect.acquireRelease(Effect.sync(scratchStore), (store) => Effect.sync(store.cleanup)).pipe(
      Effect.map((store) =>
        Layer.effectDiscard(seeding(rungs, reviewers)).pipe(
          Layer.provideMerge(
            Registry.layerSql.pipe(
              Layer.provideMerge(store.layer),
              Layer.provideMerge(Logins.layerFixed(logins)),
            ),
          ),
        ),
      ),
    ),
  );

const seeding = (rungs: ReadonlyArray<Rung>, reviewers: ReadonlyArray<Reviewer>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const seats = [...rungs, ...reviewers];
    const harnesses = [...new Set(seats.map((seat) => seat.harness))];
    yield* Effect.forEach(
      harnesses,
      (harness) =>
        sql`INSERT INTO pools(pool, harness, provider_default) VALUES (${harness}, ${harness}, ${harness})`,
      { discard: true },
    );
    const models = new Map<string, (typeof seats)[number]>();
    for (const seat of seats) {
      const model = seat.model ?? seat.name;
      const seen = models.get(model);
      if (seen !== undefined && seen.harness !== seat.harness) {
        return yield* Effect.die(
          new Error(`model ${model} is seated on harnesses ${seen.harness} and ${seat.harness}`),
        );
      }
      models.set(model, seat);
    }
    yield* Effect.forEach(
      [...models],
      ([model, seat]) =>
        addModel({
          model,
          harness: seat.harness,
          // The catalog provider that names the model; the account is read from the login.
          provider: model.includes("/") ? (model.split("/")[0] ?? seat.harness) : seat.harness,
          pool: seat.harness,
          limitScope: "model",
          modelsDev: Option.none(),
        }),
      { discard: true },
    );
    yield* Effect.forEach(
      reviewers,
      (reviewer) =>
        addReviewer({
          name: reviewer.name,
          model: reviewer.model ?? reviewer.name,
          thinking: Option.fromNullishOr(reviewer.thinking),
        }),
      { discard: true },
    );
    yield* writeRows(
      rungs.map((rung) => ({
        rung: rung.name,
        level: rung.level,
        model: rung.model ?? rung.name,
        enabled: rung.enabled,
        author: rung.author,
        unmetered: rung.unmetered,
        note: null,
        thinking: null,
      })),
    );
  });

/**
 * Seeds the store in `file` with one enabled, unmetered author rung, so a
 * dispatch has someone to start: a store with no rungs parks every task. A
 * store that already has a ladder is left as it is, so several test files
 * sharing one store may each ask.
 */
export const seedLadder = (file: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ n: number }>`SELECT count(*) AS n FROM ladder`;
    if (rows[0]?.n === 0) yield* scratchRung;
  }).pipe(
    Effect.provide(
      Registry.layerSql.pipe(
        Layer.provideMerge(connectionAt(file)),
        Layer.provide(testLoginsLayer),
      ),
    ),
  );

const scratchRung = seeding(
  [
    {
      name: "scratch",
      harness: "opencode",
      level: 0,
      model: "opencode/scratch-model",
      spends: spendsUnder("opencode", "opencode/scratch-model"),
      enabled: true,
      author: true,
      unmetered: true,
    },
  ],
  [],
);
