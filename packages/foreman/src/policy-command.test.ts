import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyCommand } from "./policy-command.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { Paths } from "./paths.ts";
import { Records } from "./records.ts";
import { scratchStore, seed } from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-policy-command-"));
const path = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = path;
const store = scratchStore();
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  store.cleanup();
});
beforeEach(() => rmSync(path, { force: true }));

// `set --scope` looks the scope up in the tracker, so the store holds one task.
await Effect.runPromise(
  seed(`
    INSERT INTO items (id, project, type, title, status, parent_id) VALUES
      ('ts-known', 'p', 'task', 'Known', 'open', NULL);
  `).pipe(Effect.provide(store.layer)),
);

const run = (...args: ReadonlyArray<string>) =>
  Effect.runPromise(
    Command.runWith(policyCommand, { version: "test" })(args).pipe(
      Effect.provide(
        Records.layer.pipe(
          Layer.provideMerge(store.layer),
          Layer.provideMerge(Paths.layer),
          Layer.provideMerge(callerFleet(false)),
          Layer.provideMerge(BunServices.layer),
        ),
      ),
    ),
  );
const written = () => JSON.parse(readFileSync(path, "utf8"));

describe("foreman policy --project", () => {
  test("set writes one project's step and leaves the fleet default alone", async () => {
    await run("set", "author", "on", "--project", "amux");
    expect(written().projects).toEqual({ amux: { steps: { author: "on" } } });
    expect(written().default.author).toBe("off");
  });

  test("set without --project still writes the fleet default", async () => {
    await run("set", "author", "ask");
    expect(written().default.author).toBe("ask");
    expect(written().projects).toEqual({});
  });

  test("pause and resume --project touch only that project", async () => {
    await run("pause", "--project", "amux");
    expect(written().paused).toBe(false);
    expect(written().projects).toEqual({ amux: { paused: true } });
    await run("resume", "--project", "amux");
    expect(written().projects).toEqual({});
  });

  test("pause without --project is the global pause", async () => {
    await run("pause");
    expect(written().paused).toBe(true);
    await run("resume");
    expect(written().paused).toBe(false);
  });

  test("clear drops the project's entry and keeps the others", async () => {
    await run("set", "land", "ask", "--project", "amux");
    await run("pause", "--project", "dfg.rocks");
    await run("clear", "--project", "amux");
    expect(written().projects).toEqual({ "dfg.rocks": { paused: true } });
  });

  test("show lists the projects' overrides", async () => {
    await run("set", "review", "on", "--project", "amux");
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(String(line));
    try {
      await run("show");
    } finally {
      console.log = original;
    }
    expect(JSON.parse(lines.join("\n")).projects).toEqual({ amux: { steps: { review: "on" } } });
  });
});

describe("foreman policy scopes", () => {
  test("set --scope writes the task's own mode, beside the default", async () => {
    await run("set", "land", "on", "--scope", "ts-known");
    expect(written().scopes).toEqual({ "ts-known": { land: "on" } });
    expect(written().default.land).toBe("off");
  });

  test("set --scope refuses a scope the tracker has no item for, and writes nothing", async () => {
    const refused = await run("set", "land", "on", "--scope", "ts-unknown").then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(refused).toContain("ts-unknown");
    expect(existsSync(path)).toBe(false);
  });

  test("clear --scope drops one step, then every step, and an emptied scope goes", async () => {
    await run("set", "land", "on", "--scope", "ts-known");
    await run("set", "review", "off", "--scope", "ts-known");
    await run("clear", "--scope", "ts-known", "--step", "land");
    expect(written().scopes).toEqual({ "ts-known": { review: "off" } });
    await run("clear", "--scope", "ts-known");
    expect(written().scopes).toEqual({});
  });

  test("clear names what to clear when neither --project nor --scope is given", async () => {
    const refused = await run("clear").then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(refused).toContain("--project");
    expect(existsSync(path)).toBe(false);
  });
});

describe("foreman policy tracker", () => {
  test("writes the choice and keeps the project's other settings", async () => {
    await run("set", "author", "on", "--project", "amux");
    await run("tracker", "github", "--project", "amux");
    expect(written().projects).toEqual({ amux: { steps: { author: "on" }, tracker: "github" } });
  });

  test("tasks is the default, so choosing it drops the key", async () => {
    await run("tracker", "github", "--project", "amux");
    await run("tracker", "tasks", "--project", "amux");
    expect(written().projects).toEqual({});
  });

  test("linear needs the Linear team and project, and writes nothing without them", async () => {
    await run("tracker", "github", "--project", "amux");
    const refused = await run("tracker", "linear", "--project", "amux").then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(refused).toContain("--team <key> and --linear-project <name>");
    expect(written().projects).toEqual({ amux: { tracker: "github" } });
  });

  test("clear keeps the tracker", async () => {
    await run("tracker", "github", "--project", "amux");
    await run("set", "land", "ask", "--project", "amux");
    await run("clear", "--project", "amux");
    expect(written().projects).toEqual({ amux: { tracker: "github" } });
  });
});
