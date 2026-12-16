import { afterAll, beforeEach, describe, expect, test } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueCommand } from "./store-commands.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { noQuota } from "./offline-host.ts";
import { TrackerError } from "./errors.ts";
import { Paths } from "./paths.ts";
import { Records } from "./records.ts";
import { Registry } from "./registry.ts";
import { scratchStore, seed, seedLadder, testSettingsLayer } from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-queue-command-"));
const path = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = path;
const store = scratchStore();
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  store.cleanup();
});
beforeEach(() => {
  rmSync(path, { force: true });
  writeFileSync(path, JSON.stringify({ queue: [], projects: { p: { checkout: "/build/p" } } }));
});

await Effect.runPromise(seedLadder(store.file));
await Effect.runPromise(
  seed(`
    INSERT INTO items (id, project, type, title, status, parent_id) VALUES
      ('ts-aaaaaa', 'p', 'task', 'Alpha', 'open', NULL),
      ('ts-bbbbbb', 'p', 'task', 'Beta', 'open', NULL),
      ('ep-cccccc', 'p', 'epic', 'Epic', 'open', NULL);
  `).pipe(Effect.provide(store.layer)),
);

const services = (worker: boolean) =>
  Records.layer.pipe(
    Layer.provideMerge(store.layer),
    Layer.provideMerge(store.registry),
    Layer.provideMerge(Paths.layer),
    Layer.provideMerge(callerFleet(worker)),
    Layer.provideMerge(noQuota),
    Layer.provideMerge(testSettingsLayer),
    Layer.provideMerge(BunServices.layer),
  );

const run = (worker: boolean, ...args: ReadonlyArray<string>) =>
  Effect.runPromise(
    Command.runWith(queueCommand, { version: "test" })(args).pipe(Effect.provide(services(worker))),
  );

/** The command over the same store, with one entry's tracker lookup failing. */
const runWithUnreadable = (unreadable: string, ...args: ReadonlyArray<string>) =>
  Effect.runPromise(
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
          Layer.provideMerge(store.layer),
          Layer.provideMerge(store.registry),
          Layer.provideMerge(Paths.layer),
          Layer.provideMerge(callerFleet(false)),
          Layer.provideMerge(noQuota),
          Layer.provideMerge(testSettingsLayer),
          Layer.provideMerge(BunServices.layer),
        ),
      ),
    ),
  );

const written = () => JSON.parse(readFileSync(path, "utf8"));

describe("foreman queue", () => {
  test("add, move and rm write the work queue in the operator's order", async () => {
    await run(false, "add", "ts-bbbbbb");
    await run(false, "add", "ep-cccccc");
    await run(false, "add", "ts-aaaaaa");
    expect(written().queue).toEqual(["ts-bbbbbb", "ep-cccccc", "ts-aaaaaa"]);
    await run(false, "move", "ts-aaaaaa", "1");
    expect(written().queue).toEqual(["ts-aaaaaa", "ts-bbbbbb", "ep-cccccc"]);
    await run(false, "rm", "ep-cccccc");
    expect(written().queue).toEqual(["ts-aaaaaa", "ts-bbbbbb"]);
  });

  test("add refuses an id no tracker has", async () => {
    const refused = await run(false, "add", "ts-unknown").then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(refused).toContain("ts-unknown");
    expect(written().queue).toEqual([]);
  });

  test("move refuses an id not in the work queue", async () => {
    const refused = await run(false, "move", "ts-aaaaaa", "1").then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(refused).toContain("not in the work queue");
  });

  test("the listing shows the work queue apart from the task list", async () => {
    await run(false, "add", "ep-cccccc");
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: ReadonlyArray<unknown>) => lines.push(args.join(" "));
    try {
      await run(false);
    } finally {
      console.log = original;
    }
    const text = lines.join("\n");
    const workAt = text.indexOf("work queue:");
    const listAt = text.indexOf("task list:");
    expect(workAt).toBeGreaterThanOrEqual(0);
    expect(listAt).toBeGreaterThan(workAt);
    expect(text.slice(workAt, listAt)).toContain("ep-cccccc");
    expect(text.slice(listAt)).toContain("ts-aaaaaa");
    expect(text.slice(listAt)).toContain("ts-bbbbbb");
  });

  test("an unreadable entry is named and the readable entries still list", async () => {
    writeFileSync(
      path,
      JSON.stringify({
        queue: ["ts-remote", "ts-bbbbbb"],
        projects: { p: { checkout: "/build/p" } },
      }),
    );
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: ReadonlyArray<unknown>) => lines.push(args.join(" "));
    try {
      await runWithUnreadable("ts-remote");
    } finally {
      console.log = original;
    }
    const text = lines.join("\n");
    const workAt = text.indexOf("work queue:");
    const listAt = text.indexOf("task list:");
    expect(text.slice(workAt, listAt)).toContain("ts-remote (unreadable:");
    expect(text.slice(workAt, listAt)).toContain("ts-bbbbbb");
    expect(text.slice(listAt)).toContain("ts-bbbbbb");
  });

  test("a fleet worker cannot write the work queue", async () => {
    const refused = await run(true, "add", "ts-aaaaaa").then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(refused).toContain("a fleet worker never writes");
    expect(written().queue).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });
});
