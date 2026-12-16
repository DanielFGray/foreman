import { afterAll, beforeEach, describe, expect, test } from "@effect/vitest";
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
import { scratchStore } from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-policy-command-"));
const path = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = path;
const store = scratchStore();
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  store.cleanup();
});
beforeEach(() => rmSync(path, { force: true }));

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

  test("slots and fallback write the slot counts", async () => {
    await run("slots", "4");
    expect(written().slots).toBe(4);
    await run("fallback", "2");
    expect(written().fallback).toBe(2);
    await run("fallback", "0");
    expect(written().fallback).toBe(0);
  });
});

describe("foreman policy tracker", () => {
  test("writes the choice and keeps the project's other settings", async () => {
    await run("pause", "--project", "amux");
    await run("tracker", "github", "--project", "amux");
    expect(written().projects).toEqual({ amux: { paused: true, tracker: "github" } });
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

  test("the old set and clear verbs are gone", async () => {
    for (const args of [
      ["set", "author", "on"],
      ["clear", "--project", "amux"],
    ]) {
      const result = await run(...args).then(
        () => undefined,
        (error: unknown) => String(error),
      );
      expect(result).toBeDefined();
      expect(existsSync(path)).toBe(false);
    }
  });
});
