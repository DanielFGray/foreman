import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, settingsLayer } from "./config.ts";
import { Paths } from "./paths.ts";

const repoRoot = join(import.meta.dir, "..");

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

  const intakeModelOf = (contents: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "foreman-config-")), "config.jsonc");
    writeFileSync(file, contents);
    process.env["FOREMAN_CONFIG"] = file;
    return Effect.gen(function* () {
      return (yield* Settings).intakeModel;
    }).pipe(
      Effect.provide(Layer.fresh(settingsLayer).pipe(Layer.provide(Layer.fresh(Paths.layer)))),
      Effect.runPromise,
    );
  };

  test("a missing config file loads every default", async () => {
    process.env["FOREMAN_CONFIG"] = join(
      mkdtempSync(join(tmpdir(), "foreman-config-")),
      "absent.jsonc",
    );
    expect(await loadPollInterval()).toBe(60);
  });

  test("a config file that does not parse still fails", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "foreman-config-")), "config.jsonc");
    writeFileSync(file, "{ not json");
    process.env["FOREMAN_CONFIG"] = file;
    expect(loadPollInterval()).rejects.toThrow();
  });

  test("intake.model defaults to opus", async () => {
    expect(await intakeModelOf("{}")).toBe("opus");
  });

  test("intake.model reads the configured model", async () => {
    expect(await intakeModelOf('{ "intake": { "model": "sonnet" } }')).toBe("sonnet");
  });
});
