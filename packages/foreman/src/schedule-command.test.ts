import { afterAll, describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Cause, Console, Effect, Layer } from "effect";
import { callerFleet } from "./fleet-fixture.ts";
import { Command } from "effect/cli";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scheduleCommand } from "./schedule-command.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-schedule-command-"));
const policyPath = join(folder, "policy.json");
const previousPolicyPath = process.env["FOREMAN_POLICY"];
process.env["FOREMAN_POLICY"] = policyPath;
afterAll(() => {
  if (previousPolicyPath === undefined) delete process.env["FOREMAN_POLICY"];
  else process.env["FOREMAN_POLICY"] = previousPolicyPath;
  rmSync(folder, { recursive: true, force: true });
});

describe("foreman schedule add", () => {
  const run = (args: ReadonlyArray<string>) =>
    Effect.exit(
      Command.runWith(scheduleCommand, { version: "test" })(args).pipe(
        Effect.provide(Layer.merge(BunServices.layer, callerFleet("operator"))),
      ),
    );

  it.live("rejects a non-positive cadence as a CLI argument error", () =>
    Effect.gen(function* () {
      const exit = yield* run([
        "add",
        "demo",
        "retro",
        "--every-landed",
        "0",
        "--title",
        "Retro",
        "--template",
        "retro.md",
      ]);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.pretty(exit.cause)).toContain("Help requested");
        expect(Cause.pretty(exit.cause)).not.toContain("SchemaError");
      }
      expect(existsSync(policyPath)).toBe(false);
    }),
  );

  it.live("adds a filing schedule, and refuses one that mixes the two actions", () =>
    Effect.gen(function* () {
      const filed = yield* run([
        "add",
        "demo",
        "retro",
        "--every-landed",
        "2",
        "--title",
        "Retro: {{ project }}",
        "--template",
        "retro.md",
      ]);
      expect(filed._tag).toBe("Success");
      expect(readFileSync(policyPath, "utf8")).toContain('"landed": 2');

      const mixed = yield* run([
        "add",
        "demo",
        "nightly",
        "--every-landed",
        "2",
        "--command",
        "bun run test",
      ]);
      expect(mixed._tag).toBe("Failure");
      if (mixed._tag === "Failure") {
        expect(Cause.pretty(mixed.cause)).toContain("fires at a clock time");
      }

      const bare = yield* run(["add", "demo", "retro"]);
      expect(bare._tag).toBe("Failure");
      if (bare._tag === "Failure") {
        expect(Cause.pretty(bare.cause)).toContain("give a cadence");
      }

      const unfiled = yield* run(["add", "demo", "retro", "--every-landed", "2"]);
      expect(unfiled._tag).toBe("Failure");
      if (unfiled._tag === "Failure") {
        expect(Cause.pretty(unfiled.cause)).toContain("--title and --template are required");
      }
    }),
  );

  it.live("adds a clock schedule that runs a command, and refuses a bad cron", () =>
    Effect.gen(function* () {
      const before = Date.now();
      const nightly = yield* run([
        "add",
        "demo",
        "nightly",
        "--cron",
        "0 9 * * 1-5",
        "--command",
        "bun run test",
      ]);
      const after = Date.now();
      expect(nightly._tag).toBe("Success");
      const written = JSON.parse(readFileSync(policyPath, "utf8"));
      const schedule = written.projects.demo.schedules.find(
        (s: { name: string }) => s.name === "nightly",
      );
      expect(schedule).toEqual({
        name: "nightly",
        labels: [],
        every: { cron: "0 9 * * 1-5", from: expect.any(String) },
        command: "bun run test",
      });
      // The cadence starts when it was added, so its first firing is its next slot.
      const from = Date.parse(schedule.every.from);
      expect(from).toBeGreaterThanOrEqual(before);
      expect(from).toBeLessThanOrEqual(after);

      const titled = yield* run([
        "add",
        "demo",
        "nightly",
        "--cron",
        "0 9 * * 1-5",
        "--command",
        "bun run test",
        "--title",
        "Nightly",
      ]);
      expect(titled._tag).toBe("Failure");
      if (titled._tag === "Failure") {
        expect(Cause.pretty(titled.cause)).toContain("leave --title and --template out");
      }

      const badCron = yield* run([
        "add",
        "demo",
        "nightly",
        "--cron",
        "tomorrow",
        "--command",
        "x",
      ]);
      expect(badCron._tag).toBe("Failure");
      if (badCron._tag === "Failure") {
        expect(Cause.pretty(badCron.cause)).toContain("cron expression");
      }

      const both = yield* run([
        "add",
        "demo",
        "nightly",
        "--cron",
        "0 9 * * 1-5",
        "--every-landed",
        "2",
        "--command",
        "x",
      ]);
      expect(both._tag).toBe("Failure");
      if (both._tag === "Failure") {
        expect(Cause.pretty(both.cause)).toContain("not both");
      }
    }),
  );

  it.live("lists both actions", () =>
    Effect.gen(function* () {
      // Its own file, not one the earlier tests in this file wrote: a test run
      // filtered to this name still has both schedules to list.
      writeFileSync(
        policyPath,
        JSON.stringify({
          projects: {
            demo: {
              schedules: [
                {
                  name: "nightly",
                  every: { cron: "0 9 * * 1-5", from: "2026-07-01T14:00:00.000Z" },
                  command: "bun run test",
                },
                {
                  name: "retro",
                  every: { landed: 2 },
                  title: "Retro: {{ project }}",
                  template: "retro.md",
                },
              ],
            },
          },
        }),
      );
      const printed: string[] = [];
      const exit = yield* Effect.exit(
        Command.runWith(scheduleCommand, { version: "test" })(["list", "--json", "demo"]).pipe(
          Effect.provide(Layer.merge(BunServices.layer, callerFleet("operator"))),
          Effect.provideService(Console.Console, {
            ...console,
            log: (...args: ReadonlyArray<string>) => printed.push(args.join(" ")),
          }),
        ),
      );
      expect(exit._tag).toBe("Success");
      const rows = JSON.parse(printed.join("\n")) as Array<Record<string, unknown>>;
      const nightly = rows.find((row) => row.name === "nightly");
      expect(nightly).toMatchObject({
        every: { cron: "0 9 * * 1-5", from: "2026-07-01T14:00:00.000Z" },
        command: "bun run test",
      });
      const retro = rows.find((row) => row.name === "retro");
      expect(retro).toMatchObject({ every: { landed: 2 }, template: "retro" });
    }),
  );

  it.live("a cadence that names both kinds is refused, not read as one", () =>
    Effect.gen(function* () {
      writeFileSync(
        policyPath,
        JSON.stringify({
          projects: {
            demo: {
              schedules: [
                {
                  name: "x",
                  every: { landed: 2, cron: "0 1 * * *", from: "2026-07-01T14:00:00.000Z" },
                  command: "true",
                },
              ],
            },
          },
        }),
      );
      const printed: string[] = [];
      const failed: string[] = [];
      const exit = yield* Effect.exit(
        Command.runWith(scheduleCommand, { version: "test" })(["list", "--json", "demo"]).pipe(
          Effect.provide(Layer.merge(BunServices.layer, callerFleet("operator"))),
          Effect.provideService(Console.Console, {
            ...console,
            log: (...args: ReadonlyArray<string>) => printed.push(args.join(" ")),
            error: (...args: ReadonlyArray<string>) => failed.push(args.join(" ")),
          }),
        ),
      );
      expect(exit._tag).toBe("Success");
      expect(failed.join("\n")).toContain("does not decode");
      expect(JSON.parse(printed.join("\n"))).toEqual([]);
    }),
  );
});
