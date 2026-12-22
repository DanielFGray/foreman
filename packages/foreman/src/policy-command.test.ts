import { afterAll, beforeEach, expect, layer } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyCommand } from "./policy-command.ts";
import { FleetError } from "./errors.ts";
import type { CheckupOptions } from "./fleet.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { Prompts } from "./prompt.ts";
import { Paths } from "./paths.ts";
import { Records } from "./records.ts";
import { ScratchStore } from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-policy-command-"));
const path = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = path;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(path, { force: true });
  checkups.length = 0;
  refuseCheckup = false;
});

const run = (...args: ReadonlyArray<string>) =>
  Command.runWith(policyCommand, { version: "test" })(args);

/** The checkups the fleet was asked to start. */
const checkups: Array<CheckupOptions> = [];

/** Set to make the next checkup fail as a fleet would. */
let refuseCheckup = false;

const commandLayer = Prompts.Default.pipe(
  Layer.provideMerge(Records.layer),
  Layer.provideMerge(ScratchStore.connected),
  Layer.provideMerge(Paths.layer),
  Layer.provideMerge(
    callerFleet("operator", {
      checkup: (options) =>
        Effect.suspend(() => {
          if (refuseCheckup) {
            return Effect.fail(new FleetError({ operation: "checkup", detail: "no hc" }));
          }
          checkups.push(options);
          return Effect.succeed({ address: "t9", started: true });
        }),
    }),
  ),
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

  it.effect("resume of a drained or paused fleet starts the checkup after the write", () =>
    Effect.gen(function* () {
      for (const held of ["drain", "pause"]) {
        yield* run(held);
        yield* run("resume");
      }
      expect(checkups.map((checkup) => checkup.instructions)).toEqual([
        expect.stringContaining("30 minutes"),
        expect.stringContaining("30 minutes"),
      ]);
    }),
  );

  it.effect("a checkup that cannot start fails the resume and leaves the fleet running", () =>
    Effect.gen(function* () {
      yield* run("drain");
      refuseCheckup = true;
      const failed = yield* Effect.flip(run("resume"));
      expect(failed).toMatchObject({ detail: expect.stringContaining("no hc") });
      expect(written().mode).toBe("running");
    }),
  );

  it.effect("resume of a running fleet, or of one project, starts no checkup", () =>
    Effect.gen(function* () {
      yield* run("resume");
      yield* run("drain");
      yield* run("resume", "--project", "amux");
      expect(checkups).toEqual([]);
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
