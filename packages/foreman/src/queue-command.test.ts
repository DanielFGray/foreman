import { afterAll, beforeEach, expect, layer } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueCommand } from "./store-commands.ts";
import { callerFleet } from "./fleet-fixture.ts";
import type { CallerRole } from "./fleet.ts";
import { noQuota } from "./offline-host.ts";
import { TrackerError } from "./errors.ts";
import { Paths } from "./paths.ts";
import { Records } from "./records.ts";
import { Registry } from "./registry.ts";
import {
  ScratchStore,
  seed,
  seedLadder,
  testLoginsLayer,
  testSettingsLayer,
} from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-queue-command-"));
const path = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = path;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(path, { force: true });
  writeFileSync(path, JSON.stringify({ queue: [], projects: { p: { checkout: "/build/p" } } }));
});

/** One scratch store for the suite: a ladder, and two tasks and an epic in project p. */
const storeLayer = Registry.layerSql.pipe(
  Layer.provideMerge(
    Layer.effectDiscard(
      Effect.gen(function* () {
        yield* seedLadder((yield* ScratchStore).file);
        yield* seed(`
          INSERT INTO items (id, project, type, title, status, parent_id) VALUES
            ('ts-aaaaaa', 'p', 'task', 'Alpha', 'open', NULL),
            ('ts-bbbbbb', 'p', 'task', 'Beta', 'open', NULL),
            ('ep-cccccc', 'p', 'epic', 'Epic', 'open', NULL);
        `);
      }),
    ),
  ),
  Layer.provideMerge(ScratchStore.connected),
  Layer.provideMerge(testLoginsLayer),
);

/**
 * The command's services over the suite's store. A test picks the caller's
 * role, so these are built per run.
 */
const services = (role: CallerRole) =>
  Records.layer.pipe(
    Layer.provideMerge(Paths.layer),
    Layer.provideMerge(callerFleet(role)),
    Layer.provideMerge(noQuota),
    Layer.provideMerge(testSettingsLayer),
    Layer.provideMerge(BunServices.layer),
  );

const run = (role: CallerRole, ...args: ReadonlyArray<string>) =>
  Command.runWith(queueCommand, { version: "test" })(args).pipe(Effect.provide(services(role)));

/** The command over the same store, with one entry's tracker lookup failing. */
const runWithUnreadable = (unreadable: string, ...args: ReadonlyArray<string>) =>
  Command.runWith(queueCommand, { version: "test" })(args).pipe(
    Effect.provide(
      Layer.effect(
        Records,
        Effect.map(Records, (real) => ({
          ...real,
          lookup: (id: string) =>
            id === unreadable
              ? Effect.fail(
                  new TrackerError({ command: `show ${id}`, detail: "tracker unreachable" }),
                )
              : real.lookup(id),
        })),
      ).pipe(
        Layer.provide(Records.layer),
        Layer.provideMerge(Paths.layer),
        Layer.provideMerge(callerFleet("operator")),
        Layer.provideMerge(noQuota),
        Layer.provideMerge(testSettingsLayer),
        Layer.provideMerge(BunServices.layer),
      ),
    ),
  );

/** What `effect` prints with console.log, the lines joined. */
const printed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lines: string[] = [];
      const original = console.log;
      console.log = (...args: ReadonlyArray<unknown>) => lines.push(args.join(" "));
      return { lines, original };
    }),
    ({ lines }) => effect.pipe(Effect.map(() => lines.join("\n"))),
    ({ original }) => Effect.sync(() => (console.log = original)),
  );

const written = () => JSON.parse(readFileSync(path, "utf8"));

layer(storeLayer, { excludeTestServices: true })("foreman queue", (it) => {
  it.effect("add, move and rm write the work queue in the operator's order", () =>
    Effect.gen(function* () {
      yield* run("operator", "add", "ts-bbbbbb");
      yield* run("operator", "add", "ep-cccccc");
      yield* run("operator", "add", "ts-aaaaaa");
      expect(written().queue).toEqual(["ts-bbbbbb", "ep-cccccc", "ts-aaaaaa"]);
      yield* run("operator", "move", "ts-aaaaaa", "1");
      expect(written().queue).toEqual(["ts-aaaaaa", "ts-bbbbbb", "ep-cccccc"]);
      yield* run("operator", "rm", "ep-cccccc");
      expect(written().queue).toEqual(["ts-aaaaaa", "ts-bbbbbb"]);
    }),
  );

  it.effect("add refuses an id no tracker has", () =>
    Effect.gen(function* () {
      const refused = String(yield* Effect.flip(run("operator", "add", "ts-unknown")));
      expect(refused).toContain("ts-unknown");
      expect(written().queue).toEqual([]);
    }),
  );

  it.effect("move refuses an id not in the work queue", () =>
    Effect.gen(function* () {
      const refused = String(yield* Effect.flip(run("operator", "move", "ts-aaaaaa", "1")));
      expect(refused).toContain("not in the work queue");
    }),
  );

  it.effect("the listing shows the work queue apart from the task list", () =>
    Effect.gen(function* () {
      yield* run("operator", "add", "ep-cccccc");
      const text = yield* printed(run("operator"));
      const workAt = text.indexOf("work queue:");
      const listAt = text.indexOf("task list:");
      expect(workAt).toBeGreaterThanOrEqual(0);
      expect(listAt).toBeGreaterThan(workAt);
      expect(text.slice(workAt, listAt)).toContain("ep-cccccc");
      expect(text.slice(listAt)).toContain("ts-aaaaaa");
      expect(text.slice(listAt)).toContain("ts-bbbbbb");
    }),
  );

  it.effect("an unreadable entry is named and the readable entries still list", () =>
    Effect.gen(function* () {
      writeFileSync(
        path,
        JSON.stringify({
          queue: ["ts-remote", "ts-bbbbbb"],
          projects: { p: { checkout: "/build/p" } },
        }),
      );
      const text = yield* printed(runWithUnreadable("ts-remote"));
      const workAt = text.indexOf("work queue:");
      const listAt = text.indexOf("task list:");
      expect(text.slice(workAt, listAt)).toContain("ts-remote (unreadable:");
      expect(text.slice(workAt, listAt)).toContain("ts-bbbbbb");
      expect(text.slice(listAt)).toContain("ts-bbbbbb");
    }),
  );

  it.effect("the checkup writes the work queue", () =>
    Effect.gen(function* () {
      yield* run("checkup", "add", "ts-aaaaaa");
      yield* run("checkup", "add", "ts-bbbbbb");
      yield* run("checkup", "move", "ts-bbbbbb", "1");
      expect(written().queue).toEqual(["ts-bbbbbb", "ts-aaaaaa"]);
      yield* run("checkup", "rm", "ts-aaaaaa");
      expect(written().queue).toEqual(["ts-bbbbbb"]);
    }),
  );

  it.effect("a fleet worker cannot write the work queue", () =>
    Effect.gen(function* () {
      const refused = String(yield* Effect.flip(run("worker", "add", "ts-aaaaaa")));
      expect(refused).toContain("a fleet worker never writes");
      expect(written().queue).toEqual([]);
      expect(existsSync(path)).toBe(true);
    }),
  );
});
