import { afterAll, describe, expect, it, test } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option, Schema as S } from "effect";
import { Fleet } from "./fleet.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSchedule,
  addToQueue,
  clearProject,
  closedQueueIds,
  DEFAULT_POLICY,
  dropClosedQueue,
  isRunSchedule,
  markRemoving,
  modeOf,
  moveInQueue,
  pauseProject,
  Policy,
  registerProject,
  removeFromQueue,
  removeSchedule,
  schedulesOf,
  setFallback,
  setProjectTracker,
  unregisterProjects,
  pullRequestOf,
  type RunSchedule,
  type Schedule,
  intakeRungOf,
  setIntake,
} from "./policy.ts";
import type { Item } from "./records.ts";
import { TrackerError } from "./errors.ts";
import { readPolicy, updatePolicy, updateQueue } from "./policy-file.ts";

/** A clock schedule's start, as the policy file writes it. */
const START = "2026-07-01T14:00:00.000Z";

/** A stand-in for a tracker item, which the cleanup reads only `status` of. */
const item = (status: string) => ({ status }) as unknown as Item;

describe("modeOf", () => {
  test("the default policy is running, and the mode is the one the file names", () => {
    expect(modeOf(DEFAULT_POLICY)).toBe("running");
    expect(modeOf({ ...DEFAULT_POLICY, mode: "draining" })).toBe("draining");
    expect(modeOf({ ...DEFAULT_POLICY, mode: "paused" })).toBe("paused");
  });
});

describe("the work queue writes", () => {
  test("add appends once, rm removes, move puts an entry at a one-based position", () => {
    let policy = addToQueue(DEFAULT_POLICY, "ts-b");
    policy = addToQueue(policy, "ts-a");
    policy = addToQueue(policy, "ts-b");
    expect(policy.queue).toEqual(["ts-b", "ts-a"]);
    expect(moveInQueue(policy, "ts-a", 1).queue).toEqual(["ts-a", "ts-b"]);
    expect(moveInQueue(policy, "ts-b", 99).queue).toEqual(["ts-a", "ts-b"]);
    expect(removeFromQueue(policy, "ts-b").queue).toEqual(["ts-a"]);
    expect(removeFromQueue(policy, "missing").queue).toEqual(["ts-b", "ts-a"]);
    expect(moveInQueue(policy, "missing", 1)).toBe(policy);
  });

  test("fallback sets the slot count", () => {
    expect(setFallback(DEFAULT_POLICY, 2).fallback).toBe(2);
    expect(DEFAULT_POLICY.fallback).toBe(0);
  });

  it.live(
    "closedQueueIds names done, canceled and gone entries, and keeps open, started or unreadable ones",
    () =>
      Effect.gen(function* () {
        const lookup = (id: string) =>
          id === "unreadable"
            ? Effect.fail(
                new TrackerError({ command: "show unreadable", detail: "tracker unreachable" }),
              )
            : Effect.succeed(
                id === "open"
                  ? Option.some(item("open"))
                  : id === "started"
                    ? Option.some(item("in_progress"))
                    : id === "done"
                      ? Option.some(item("done"))
                      : id === "canceled"
                        ? Option.some(item("canceled"))
                        : Option.none<Item>(),
              );
        const policy = ["open", "started", "done", "canceled", "missing", "unreadable"].reduce(
          addToQueue,
          DEFAULT_POLICY,
        );
        const closed = yield* closedQueueIds(policy, lookup);
        expect(closed).toEqual(["done", "canceled", "missing"]);
        expect(dropClosedQueue(policy, new Set(closed)).queue).toEqual([
          "open",
          "started",
          "unreadable",
        ]);
      }),
  );
});

describe("the policy file", () => {
  const folder = mkdtempSync(join(tmpdir(), "foreman-policy-test-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Fleet>) =>
    effect.pipe(Effect.provide(Layer.merge(BunServices.layer, callerFleet("operator"))));

  it.live("a missing file is the default policy", () =>
    Effect.gen(function* () {
      const read = yield* run(readPolicy(join(folder, "missing.json")));
      expect(read.policy).toEqual(DEFAULT_POLICY);
      expect(read.error).toBeUndefined();
    }),
  );

  it.live("a file that does not decode pauses the fleet and says why", () =>
    Effect.gen(function* () {
      const path = join(folder, "broken.json");
      writeFileSync(path, `{ "slots": "many" }`);
      const read = yield* run(readPolicy(path));
      expect(read.policy.mode).toBe("paused");
      expect(read.error).toContain("does not decode");
    }),
  );

  it.live("an old paused field fails closed and names the field", () =>
    Effect.gen(function* () {
      const path = join(folder, "old-policy.json");
      writeFileSync(path, JSON.stringify({ paused: true }));
      const read = yield* run(readPolicy(path));
      expect(read.policy.mode).toBe("paused");
      expect(read.error).toContain("paused");
    }),
  );

  it.live("an update writes the change whole and leaves no temporary file", () =>
    Effect.gen(function* () {
      const path = join(folder, "policy.json");
      yield* run(updatePolicy(path, (policy) => ({ ...policy, slots: 5 })));
      yield* run(updatePolicy(path, (policy) => ({ ...policy, mode: "paused" as const })));
      const written = JSON.parse(readFileSync(path, "utf8"));
      expect(written.slots).toBe(5);
      expect(written.mode).toBe("paused");
      expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    }),
  );

  it.live("an update starts over when the file changed under it", () =>
    Effect.gen(function* () {
      const path = join(folder, "raced.json");
      writeFileSync(path, JSON.stringify({ slots: 2 }));
      let calls = 0;
      yield* run(
        updatePolicy(path, (policy) => {
          calls += 1;
          // Another writer changes the file after this one read it, once.
          if (calls === 1) writeFileSync(path, JSON.stringify({ slots: 2, mode: "paused" }));
          return { ...policy, slots: 4 };
        }),
      );
      const written = JSON.parse(readFileSync(path, "utf8"));
      expect(calls).toBe(2);
      // The other writer's pause survives, and this writer's change is on top.
      expect(written).toMatchObject({ slots: 4, mode: "paused" });
    }),
  );

  it.live("an update from a fleet worker is refused and leaves the file as it was", () =>
    Effect.gen(function* () {
      // A no-op change still rewrites a file whose text is not the current
      // encoding (an older shape, an unknown key), which is how a worker's
      // checkout migrates the live file; the refusal must come before the read.
      const path = join(folder, "worker.json");
      const before = JSON.stringify({ slots: 2, grants: { "ts-live": { land: "on" } } });
      writeFileSync(path, before);
      const result = yield* Effect.flip(updatePolicy(path, (policy) => policy)).pipe(
        Effect.provide(Layer.merge(BunServices.layer, callerFleet("worker"))),
      );
      expect(result._tag).toBe("PolicyError");
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.live("a worker cannot write the work queue either", () =>
    Effect.gen(function* () {
      const path = join(folder, "worker-queue.json");
      writeFileSync(path, JSON.stringify({ slots: 2, queue: ["ts-open"] }));
      const before = readFileSync(path, "utf8");
      const result = yield* Effect.flip(
        updateQueue(path, (policy) => addToQueue(policy, "ts-new")),
      ).pipe(Effect.provide(Layer.merge(BunServices.layer, callerFleet("worker"))));
      expect(result._tag).toBe("PolicyError");
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.live("the checkup writes the work queue", () =>
    Effect.gen(function* () {
      const path = join(folder, "checkup-queue.json");
      writeFileSync(path, JSON.stringify({ slots: 2, queue: ["ts-open"] }));
      yield* updateQueue(path, (policy) => addToQueue(policy, "ts-new")).pipe(
        Effect.provide(Layer.merge(BunServices.layer, callerFleet("checkup"))),
      );
      expect(JSON.parse(readFileSync(path, "utf8")).queue).toEqual(["ts-open", "ts-new"]);
    }),
  );

  it.live("the checkup is refused every write but the queue, and the file stays as it was", () =>
    Effect.gen(function* () {
      const path = join(folder, "checkup-slots.json");
      const before = JSON.stringify({ slots: 2, queue: [] });
      writeFileSync(path, before);
      const result = yield* Effect.flip(
        updatePolicy(path, (policy) => ({ ...policy, slots: 9 })),
      ).pipe(Effect.provide(Layer.merge(BunServices.layer, callerFleet("checkup"))));
      expect(result._tag).toBe("PolicyError");
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.live("an update refuses a file that does not decode", () =>
    Effect.gen(function* () {
      const path = join(folder, "refused.json");
      writeFileSync(path, "not json");
      const result = yield* run(Effect.flip(updatePolicy(path, (policy) => policy)));
      expect(result._tag).toBe("PolicyError");
      expect(readFileSync(path, "utf8")).toBe("not json");
    }),
  );

  it.live("a policy file without projects or queue decodes with none", () =>
    Effect.gen(function* () {
      const decoded = yield* S.decodeEffect(S.fromJsonString(Policy))(JSON.stringify({ slots: 2 }));
      expect(decoded.projects).toEqual({});
      expect(decoded.queue).toEqual([]);
      expect(decoded.fallback).toBe(0);
    }),
  );

  test("a negative fallback refuses to decode", () => {
    expect(() => S.decodeSync(Policy)({ fallback: -1 })).toThrow();
  });

  test("the question wait defaults to an hour, and refuses less than a minute", () => {
    expect(S.decodeSync(Policy)({}).questionWaitMinutes).toBe(60);
    expect(S.decodeSync(Policy)({ questionWaitMinutes: 5 }).questionWaitMinutes).toBe(5);
    expect(() => S.decodeSync(Policy)({ questionWaitMinutes: 0 })).toThrow();
  });
});

describe("per-project settings", () => {
  test("pull-request settings default to a comment review and a park, and survive a clear", () => {
    expect(pullRequestOf(DEFAULT_POLICY, "alpha")).toEqual({
      review: "comment",
      reviewTokenEnv: undefined,
      closed: "park",
    });
    const policy: Policy = {
      ...DEFAULT_POLICY,
      projects: {
        alpha: { pullRequest: { review: "approve", reviewTokenEnv: "BOT_TOKEN" }, paused: true },
      },
    };
    expect(pullRequestOf(policy, "alpha")).toEqual({
      review: "approve",
      reviewTokenEnv: "BOT_TOKEN",
      closed: "park",
    });
    expect(clearProject(policy, "alpha").projects).toEqual({
      alpha: { pullRequest: { review: "approve", reviewTokenEnv: "BOT_TOKEN" } },
    });
  });

  test("pause and resume one project, dropping an emptied entry", () => {
    const policy = pauseProject(DEFAULT_POLICY, "alpha", true);
    expect(policy.projects).toEqual({ alpha: { paused: true } });
    expect(pauseProject(policy, "alpha", false).projects).toEqual({});
    expect(pauseProject(DEFAULT_POLICY, "alpha", false).projects).toEqual({});
  });
});

describe("setProjectTracker", () => {
  const place = { team: "ENG", project: "Foreman" };

  test("stores the Linear place with linear, keeps it on clear, and drops it on another tracker", () => {
    const linear = setProjectTracker(DEFAULT_POLICY, "alpha", "linear", place);
    expect(linear.projects).toEqual({ alpha: { tracker: "linear", linear: place } });
    expect(clearProject(pauseProject(linear, "alpha", true), "alpha").projects).toEqual(
      linear.projects,
    );
    expect(setProjectTracker(linear, "alpha", "github").projects).toEqual({
      alpha: { tracker: "github" },
    });
    expect(setProjectTracker(linear, "alpha", "tasks").projects).toEqual({});
  });
});

describe("schedules", () => {
  const retro: Schedule = {
    name: "retro",
    every: { landed: 5 },
    title: "Retro: {{ project }} since {{ since }}",
    template: "retro",
    labels: ["research"],
  };

  test("add replaces one of the same name and remove drops an empty project entry", () => {
    const first = addSchedule(DEFAULT_POLICY, "alpha", retro);
    expect(schedulesOf(first, "alpha")).toEqual([retro]);
    const replaced = addSchedule(first, "alpha", { ...retro, every: { landed: 3 } });
    expect(schedulesOf(replaced, "alpha")).toEqual([{ ...retro, every: { landed: 3 } }]);
    expect(removeSchedule(replaced, "alpha", "retro").projects).toEqual({});
  });

  test("a template named with .md decodes to its stem, the name Prompts reads", () => {
    const decoded = S.decodeSync(Policy)({
      projects: { alpha: { schedules: [{ ...retro, template: "retro.md" }] } },
    });
    expect(schedulesOf(decoded, "alpha")).toEqual([retro]);
    const written = S.encodeSync(Policy)(decoded);
    expect(written.projects?.["alpha"]?.schedules?.[0]?.template).toBe("retro");
  });

  test("a clock schedule decodes with its command, its start and none of the filing's fields", () => {
    const nightly = {
      name: "nightly",
      every: { cron: "0 9 * * 1-5", from: START },
      command: "bun run test",
    };
    const decoded = S.decodeSync(Policy)({ projects: { alpha: { schedules: [nightly] } } });
    const [schedule] = schedulesOf(decoded, "alpha");
    const expected: RunSchedule = {
      ...nightly,
      every: { cron: "0 9 * * 1-5", from: new Date(START) },
      labels: [],
    };
    expect(schedule).toEqual(expected);
    expect(isRunSchedule(schedule!)).toBe(true);
    const written = S.encodeSync(Policy)(decoded);
    expect(written.projects?.["alpha"]?.schedules?.[0]).toEqual({ ...nightly, labels: [] });
  });

  test("a clock schedule that states no start, or a start that is no instant, refuses to decode", () => {
    for (const every of [{ cron: "0 9 * * *" }, { cron: "0 9 * * *", from: "soon" }]) {
      expect(() =>
        S.decodeUnknownSync(Policy)({
          projects: { alpha: { schedules: [{ name: "nightly", every, command: "x" }] } },
        }),
      ).toThrow();
    }
  });

  test("a cron expression the calendar cannot name refuses to decode", () => {
    expect(() =>
      S.decodeSync(Policy)({
        projects: {
          alpha: {
            schedules: [
              { name: "nightly", every: { cron: "tomorrow", from: START }, command: "x" },
            ],
          },
        },
      }),
    ).toThrow();
  });

  test("a schedule that mixes the two actions refuses to decode", () => {
    expect(() =>
      S.decodeUnknownSync(Policy)({
        projects: {
          alpha: {
            schedules: [
              { name: "x", every: { landed: 1 }, title: "t", template: "r", command: "ls" },
            ],
          },
        },
      }),
    ).toThrow();
    expect(() =>
      S.decodeUnknownSync(Policy)({
        projects: {
          alpha: {
            schedules: [
              { name: "x", every: { cron: "0 9 * * *", from: START }, command: "ls", title: "t" },
            ],
          },
        },
      }),
    ).toThrow();
  });

  test("a cadence that names both kinds refuses to decode", () => {
    expect(() =>
      S.decodeUnknownSync(Policy)({
        projects: {
          alpha: {
            schedules: [
              {
                name: "x",
                every: { landed: 2, cron: "0 1 * * *", from: START },
                command: "true",
              },
            ],
          },
        },
      }),
    ).toThrow();
    expect(() =>
      S.decodeUnknownSync(Policy)({
        projects: {
          alpha: {
            schedules: [
              {
                name: "x",
                every: { landed: 2, cron: "0 1 * * *", from: START },
                title: "t",
                template: "r",
              },
            ],
          },
        },
      }),
    ).toThrow();
  });

  test("a clear keeps schedules with the tracker and pull-request settings", () => {
    const policy = clearProject(
      pauseProject(addSchedule(DEFAULT_POLICY, "alpha", retro), "alpha", true),
      "alpha",
    );
    expect(policy.projects).toEqual({ alpha: { schedules: [retro] } });
  });

  it.live("a schedule survives a write and a read", () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "foreman-schedule-"));
      const path = join(folder, "policy.json");
      try {
        writeFileSync(
          path,
          JSON.stringify({
            slots: 2,
            queue: ["ts-a"],
            projects: { alpha: { schedules: [retro] } },
          }),
        );
        const read = yield* readPolicy(path).pipe(Effect.provide(BunServices.layer));
        expect(read.error).toBeUndefined();
        expect(schedulesOf(read.policy, "alpha")).toEqual([retro]);
        yield* updatePolicy(path, (policy) =>
          addSchedule(policy, "alpha", { ...retro, every: { landed: 7 } }),
        ).pipe(Effect.provide(Layer.merge(BunServices.layer, callerFleet("operator"))));
        const again = yield* readPolicy(path).pipe(Effect.provide(BunServices.layer));
        expect(schedulesOf(again.policy, "alpha")).toEqual([{ ...retro, every: { landed: 7 } }]);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  );

  const strays: ReadonlyArray<readonly [string, string, unknown]> = [
    ["top level", "mystery", { slots: 2, mystery: true }],
    ["project", "leftover", { projects: { alpha: { leftover: "x" } } }],
    [
      "schedule entry",
      "mystery",
      { projects: { alpha: { schedules: [{ ...retro, mystery: true }] } } },
    ],
  ];
  for (const [where, field, body] of strays) {
    it.live(`an unknown field at the ${where} pauses the fleet and names the field`, () =>
      Effect.gen(function* () {
        const folder = mkdtempSync(join(tmpdir(), "foreman-schedule-"));
        const path = join(folder, "policy.json");
        try {
          writeFileSync(path, JSON.stringify(body));
          const read = yield* readPolicy(path).pipe(Effect.provide(BunServices.layer));
          expect(read.policy.mode).toBe("paused");
          expect(read.error).toContain(field);
        } finally {
          rmSync(folder, { recursive: true, force: true });
        }
      }),
    );
  }
});

describe("the project registry", () => {
  const registered = registerProject(DEFAULT_POLICY, "app", "/work/app", "github");

  test("registering sets the checkout and the tracker", () => {
    expect(registered.projects["app"]).toEqual({ checkout: "/work/app", tracker: "github" });
  });

  test("registering again clears a drain mark", () => {
    const again = registerProject(markRemoving(registered, "app"), "app", "/work/app", undefined);
    expect(again.projects["app"]).toEqual({ checkout: "/work/app", tracker: "github" });
  });

  test("unregistering clears only the checkout and the mark", () => {
    const kept = pauseProject(markRemoving(registered, "app"), "app", true);
    expect(unregisterProjects(kept, ["app"]).projects["app"]).toEqual({
      tracker: "github",
      paused: true,
    });
  });

  test("an entry with nothing else left goes with its registration", () => {
    expect(
      unregisterProjects(registerProject(DEFAULT_POLICY, "app", "/work/app", undefined), ["app"])
        .projects,
    ).toEqual({});
  });

  test("a checkout must be an absolute path", () => {
    expect(() =>
      S.decodeUnknownSync(Policy)({ ...DEFAULT_POLICY, projects: { app: { checkout: "app" } } }),
    ).toThrow();
  });

  test("a policy written before the registry still decodes", () => {
    expect(
      S.decodeUnknownSync(Policy)({ ...DEFAULT_POLICY, projects: { app: { tracker: "github" } } })
        .projects["app"],
    ).toEqual({ tracker: "github" });
  });
});

describe("the intake rung", () => {
  test("a project's own rung wins over the fleet default", () => {
    const policy = setIntake(setIntake(DEFAULT_POLICY, undefined, "sol"), "proj", "mimo");
    expect(intakeRungOf(policy, "proj")).toBe("mimo");
    expect(intakeRungOf(policy, "other")).toBe("sol");
  });

  test("no rung is named when neither the project nor the fleet sets one", () => {
    expect(intakeRungOf(DEFAULT_POLICY, "proj")).toBeUndefined();
  });

  test("clearing a project keeps its intake rung, like its tracker", () => {
    const policy = setIntake(DEFAULT_POLICY, "proj", "mimo");
    expect(intakeRungOf(clearProject(policy, "proj"), "proj")).toBe("mimo");
  });
});
