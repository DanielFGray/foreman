import { afterEach, describe, expect, test } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, settingsLayer } from "./config.ts";
import { Paths } from "./paths.ts";

const repoRoot = join(import.meta.dirname, "..");

const loadPollInterval = () =>
  Effect.gen(function* () {
    const config = yield* Settings;
    return config.pollInterval;
  }).pipe(
    Effect.provide(Layer.fresh(settingsLayer).pipe(Layer.provide(Layer.fresh(Paths.layer)))),
    Effect.runPromise,
  );

describe("settings", () => {
  const savedCwd = process.cwd();
  const saved = process.env["FOREMAN_CONFIG"];

  afterEach(() => {
    process.chdir(savedCwd);
    if (saved === undefined) delete process.env["FOREMAN_CONFIG"];
    else process.env["FOREMAN_CONFIG"] = saved;
  });

  test("resolves a relative FOREMAN_CONFIG against the working directory", async () => {
    process.chdir(repoRoot);
    process.env["FOREMAN_CONFIG"] = join("e2e", "config.jsonc");
    expect(await loadPollInterval()).toBe(5);
  });

  test("reads an absolute FOREMAN_CONFIG from any working directory", async () => {
    process.chdir("/tmp");
    process.env["FOREMAN_CONFIG"] = join(repoRoot, "e2e", "config.jsonc");
    expect(await loadPollInterval()).toBe(5);
  });

  test("a missing config file loads every default", async () => {
    process.env["FOREMAN_CONFIG"] = join(
      mkdtempSync(join(tmpdir(), "foreman-config-")),
      "absent.jsonc",
    );
    expect(await loadPollInterval()).toBe(60);
  });

  test("pacing defaults to today's rule, and an account overrides one number", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "foreman-config-")), "config.jsonc");
    writeFileSync(
      file,
      '{ "pacing": { "accounts": { "openai subscription": { "marginPercent": 4 } } } }',
    );
    process.env["FOREMAN_CONFIG"] = file;
    const paces = await Effect.gen(function* () {
      const config = yield* Settings;
      return [config.paceOf("anthropic subscription"), config.paceOf("openai subscription")];
    }).pipe(
      Effect.provide(Layer.fresh(settingsLayer).pipe(Layer.provide(Layer.fresh(Paths.layer)))),
      Effect.runPromise,
    );
    expect(paces).toEqual([
      { freeSharePercent: 10, marginPercent: 0 },
      { freeSharePercent: 10, marginPercent: 4 },
    ]);
  });

  test("a config file that does not parse still fails", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "foreman-config-")), "config.jsonc");
    writeFileSync(file, "{ not json");
    process.env["FOREMAN_CONFIG"] = file;
    await expect(loadPollInterval()).rejects.toThrow();
  });
});
