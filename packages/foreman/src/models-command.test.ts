import { afterEach, describe, expect, it, test } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { readLadder, readModels, readReviewers } from "./registry.ts";
import { EMPTY_LADDER, ladderProblem } from "./ladder.ts";
import { driftFindings, ladderCommand } from "./ladder-command.ts";
import { modelsCommand } from "./models-command.ts";
import { reviewersCommand } from "./reviewers-command.ts";
import { withStore } from "./scratch-store.ts";

const models = (...args: ReadonlyArray<string>) =>
  Command.runWith(modelsCommand, { version: "test" })(args).pipe(Effect.provide(BunServices.layer));
const ladder = (...args: ReadonlyArray<string>) =>
  Command.runWith(ladderCommand, { version: "test" })(args).pipe(Effect.provide(BunServices.layer));
const reviewers = (...args: ReadonlyArray<string>) =>
  Command.runWith(reviewersCommand, { version: "test" })(args).pipe(
    Effect.provide(BunServices.layer),
  );

afterEach(() => {
  process.exitCode = 0;
});

describe("foreman models add", () => {
  it.live("seeds a pool and model so ladder and reviewers add can run on an empty store", () =>
    withStore(
      "",
      Effect.gen(function* () {
        expect(yield* readModels).toEqual([]);
        expect(ladderProblem(yield* readLadder)).toBe(EMPTY_LADDER);

        yield* models(
          "add",
          "opencode/deepseek-v4-pro",
          "--harness",
          "opencode",
          "--provider",
          "opencode",
          "--pool",
          "OpenCode Zen",
        );
        expect(yield* readModels).toEqual([
          {
            model: "opencode/deepseek-v4-pro",
            harness: "opencode",
            provider: "opencode",
            modelsDev: null,
            retired: false,
            account: {
              name: "opencode zen",
              vendor: "opencode",
              login: "zen",
              unreadable: null,
            },
          },
        ]);

        yield* ladder("add", "cheap", "opencode/deepseek-v4-pro", "--thinking", "medium");
        expect((yield* readLadder).map((rung) => rung.name)).toEqual(["cheap"]);

        yield* reviewers("add", "opencode/deepseek-v4-pro");
        expect((yield* readReviewers).map((one) => one.name)).toEqual(["opencode/deepseek-v4-pro"]);
      }),
    ),
  );

  it.live("reuses an existing pool and refuses a model already listed", () =>
    withStore(
      "",
      Effect.gen(function* () {
        yield* models(
          "add",
          "opencode/a",
          "--harness",
          "opencode",
          "--provider",
          "opencode",
          "--pool",
          "Shared",
        );
        yield* models(
          "add",
          "opencode/b",
          "--harness",
          "opencode",
          "--provider",
          "opencode",
          "--pool",
          "Shared",
        );
        expect((yield* readModels).map((one) => one.model)).toEqual(["opencode/a", "opencode/b"]);
        const taken = yield* Effect.flip(
          models(
            "add",
            "opencode/a",
            "--harness",
            "opencode",
            "--provider",
            "opencode",
            "--pool",
            "Shared",
          ),
        );
        expect(String(taken)).toMatch(/already listed/);
      }),
    ),
  );
});

describe("foreman ladder drift", () => {
  const rung = (
    rung: string,
    model: string,
    overrides: { harness?: string; state?: string } = {},
  ) => ({
    rung,
    model,
    harness: overrides.harness ?? "opencode",
    state: overrides.state ?? "trial",
  });

  test("lists every free model no rung names, and still names a rung opencode dropped", () => {
    // The registered model is not on the ladder: "the registry knows it" is not
    // "a rung names it", and only the latter is capacity foreman has put to work.
    const listed = new Set([
      "opencode/rung-free",
      "opencode/registered-free",
      "opencode/off-ladder-free",
      "opencode/paid",
      "opencode-go/also-free",
    ]);
    expect(
      driftFindings(listed, [rung("named", "opencode/rung-free"), rung("gone", "opencode/gone")]),
    ).toEqual([
      "drift: rung gone names opencode/gone, which opencode no longer lists",
      "candidate: opencode/registered-free is free in opencode and named by no rung",
      "candidate: opencode/off-ladder-free is free in opencode and named by no rung",
      "candidate: opencode-go/also-free is free in opencode and named by no rung",
    ]);
  });

  test("a disabled rung still names its model, and its absence is not drift", () => {
    // Disabling a rung retires it from dispatch, not from the ladder's names.
    const listed = new Set(["opencode/off-free", "opencode/resting-free"]);
    expect(
      driftFindings(listed, [
        rung("resting", "opencode/resting-free", { state: "disabled" }),
        rung("dropped", "opencode/dropped", { state: "disabled" }),
      ]),
    ).toEqual(["candidate: opencode/off-free is free in opencode and named by no rung"]);
  });
});
