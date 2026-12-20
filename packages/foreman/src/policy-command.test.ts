import { afterAll, beforeEach, expect, layer } from "@effect/vitest";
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
import { ScratchStore } from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-policy-command-"));
const path = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = path;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => rmSync(path, { force: true }));

const run = (...args: ReadonlyArray<string>) =>
  Command.runWith(policyCommand, { version: "test" })(args);

const commandLayer = Records.layer.pipe(
  Layer.provideMerge(ScratchStore.connected),
  Layer.provideMerge(Paths.layer),
  Layer.provideMerge(callerFleet(false)),
  Layer.provideMerge(BunServices.layer),
);
const written = () => JSON.parse(readFileSync(path, "utf8"));

layer(commandLayer, { excludeTestServices: true })("foreman policy --project", (it) => {
  it.effect("pause and resume --project touch only that project", () =>
    Effect.gen(function* () {
      yield* run("pause", "--project", "amux");
      expect(written().mode).toBe("running");
      expect(written().projects).toEqual({ amux: { paused: true } });
      yield* run("resume", "--project", "amux");
      expect(written().projects).toEqual({});
    }),
  );

  it.effect("pause without --project is the global pause", () =>
    Effect.gen(function* () {
      yield* run("pause");
      expect(written().mode).toBe("paused");
      yield* run("resume");
      expect(written().mode).toBe("running");
    }),
  );

  it.effect("drain stops new starts, and resume returns the fleet to running", () =>
    Effect.gen(function* () {
      yield* run("drain");
      expect(written().mode).toBe("draining");
      yield* run("resume");
      expect(written().mode).toBe("running");
    }),
  );

  it.effect("slots and fallback write the slot counts", () =>
    Effect.gen(function* () {
      yield* run("slots", "4");
      expect(written().slots).toBe(4);
      yield* run("fallback", "2");
      expect(written().fallback).toBe(2);
      yield* run("fallback", "0");
      expect(written().fallback).toBe(0);
    }),
  );
});

layer(commandLayer, { excludeTestServices: true })("foreman policy tracker", (it) => {
  it.effect("writes the choice and keeps the project's other settings", () =>
    Effect.gen(function* () {
      yield* run("pause", "--project", "amux");
      yield* run("tracker", "github", "--project", "amux");
      expect(written().projects).toEqual({ amux: { paused: true, tracker: "github" } });
    }),
  );

  it.effect("tasks is the default, so choosing it drops the key", () =>
    Effect.gen(function* () {
      yield* run("tracker", "github", "--project", "amux");
      yield* run("tracker", "tasks", "--project", "amux");
      expect(written().projects).toEqual({});
    }),
  );

  it.effect("linear needs the Linear team and project, and writes nothing without them", () =>
    Effect.gen(function* () {
      yield* run("tracker", "github", "--project", "amux");
      const refused = String(yield* Effect.flip(run("tracker", "linear", "--project", "amux")));
      expect(refused).toContain("--team <key> and --linear-project <name>");
      expect(written().projects).toEqual({ amux: { tracker: "github" } });
    }),
  );

  it.effect("the old set and clear verbs are gone", () =>
    Effect.gen(function* () {
      for (const args of [
        ["set", "author", "on"],
        ["clear", "--project", "amux"],
      ]) {
        const result = String(yield* Effect.flip(run(...args)));
        expect(result).toBeDefined();
        expect(existsSync(path)).toBe(false);
      }
    }),
  );
});
