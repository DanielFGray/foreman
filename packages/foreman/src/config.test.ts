import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, settingsLayer } from "./config.ts";
import { Paths } from "./paths.ts";

const repoRoot = join(import.meta.dirname, "..");

// Fresh layers: each test sets FOREMAN_CONFIG and the working directory before it reads.
const loadPollInterval = () =>
  Effect.gen(function* () {
    const config = yield* Settings;
    return config.pollInterval;
  }).pipe(Effect.provide(Layer.fresh(settingsLayer).pipe(Layer.provide(Layer.fresh(Paths.layer)))));

describe("settings", () => {
  const savedCwd = process.cwd();
  const saved = process.env["FOREMAN_CONFIG"];

  afterEach(() => {
    process.chdir(savedCwd);
    if (saved === undefined) delete process.env["FOREMAN_CONFIG"];
    else process.env["FOREMAN_CONFIG"] = saved;
  });

  it.live("resolves a relative FOREMAN_CONFIG against the working directory", () =>
    Effect.gen(function* () {
      process.chdir(repoRoot);
      process.env["FOREMAN_CONFIG"] = join("e2e", "config.jsonc");
      expect(yield* loadPollInterval()).toBe(5);
    }),
  );

  it.live("reads an absolute FOREMAN_CONFIG from any working directory", () =>
    Effect.gen(function* () {
      process.chdir("/tmp");
      process.env["FOREMAN_CONFIG"] = join(repoRoot, "e2e", "config.jsonc");
      expect(yield* loadPollInterval()).toBe(5);
    }),
  );

  it.live("a missing config file loads every default", () =>
    Effect.gen(function* () {
      process.env["FOREMAN_CONFIG"] = join(
        mkdtempSync(join(tmpdir(), "foreman-config-")),
        "absent.jsonc",
      );
      expect(yield* loadPollInterval()).toBe(60);
    }),
  );

  it.live("pacing defaults to today's rule, and an account overrides one number", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "foreman-config-")), "config.jsonc");
      writeFileSync(
        file,
        '{ "pacing": { "accounts": { "openai subscription": { "marginPercent": 4 } } } }',
      );
      process.env["FOREMAN_CONFIG"] = file;
      const paces = yield* Effect.gen(function* () {
        const config = yield* Settings;
        return [config.paceOf("anthropic subscription"), config.paceOf("openai subscription")];
      }).pipe(
        Effect.provide(Layer.fresh(settingsLayer).pipe(Layer.provide(Layer.fresh(Paths.layer)))),
      );
      expect(paces).toEqual([
        { freeSharePercent: 10, marginPercent: 0 },
        { freeSharePercent: 10, marginPercent: 4 },
      ]);
    }),
  );

  it.live("a config file that does not parse still fails", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "foreman-config-")), "config.jsonc");
      writeFileSync(file, "{ not json");
      process.env["FOREMAN_CONFIG"] = file;
      yield* Effect.flip(loadPollInterval());
    }),
  );
});
