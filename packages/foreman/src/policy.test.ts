import { afterAll, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option, Schema as S } from "effect";
import { Fleet } from "./fleet.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSchedule,
  chainFor,
  clearProject,
  clearScope,
  closedScopeIds,
  DEFAULT_POLICY,
  dropClosedScopes,
  dropNext,
  setNext,
  spentNextIds,
  isRunSchedule,
  markRemoving,
  modeForTask,
  modeOf,
  pauseProject,
  permit,
  Policy,
  registerProject,
  removeSchedule,
  schedulesOf,
  scopeChainsOf,
  setProjectStep,
  setProjectTracker,
  setScopeStep,
  unregisterProjects,
  pullRequestOf,
  type RunSchedule,
  type Schedule,
} from "./policy.ts";
import type { Item } from "./records.ts";
import { readPolicy, updatePolicy } from "./policy-file.ts";

const withScopes = (scopes: Policy["scopes"]): Policy => ({ ...DEFAULT_POLICY, scopes });

/** A clock schedule's start, as the policy file writes it. */
const START = "2026-07-01T14:00:00.000Z";

const task = (id: string, project = "alpha") => ({ id, project });

/** A stand-in for a tracker item, which the cleanup reads only `status` of. */
const item = (status: string) => ({ status }) as unknown as Item;

const chains = (entries: ReadonlyArray<readonly [string, ...string[]]>) =>
  new Map(entries.map(([id, ...outer]) => [id, [id, ...outer]] as const));

describe("modeOf", () => {
  const solo = { "ts-solo": { land: "on" as const } };

  test("a fleet with no step on at any level is idle", () => {
    expect(modeOf(DEFAULT_POLICY)).toBe("idle");
  });

  test("one default step or one scope mode makes it running", () => {
    expect(
      modeOf({ ...DEFAULT_POLICY, default: { ...DEFAULT_POLICY.default, review: "on" } }),
    ).toBe("running");
    expect(modeOf(withScopes(solo))).toBe("running");
  });

  test("an ask step makes the fleet running, since it reports work", () => {
    expect(modeOf({ ...DEFAULT_POLICY, default: { ...DEFAULT_POLICY.default, land: "ask" } })).toBe(
      "running",
    );
  });

  test("a scope mode to off alone is not a running step", () => {
    expect(modeOf(withScopes({ "ts-solo": { land: "off" } }))).toBe("idle");
  });

  test("an off step is not a running step", () => {
    expect(modeOf({ ...DEFAULT_POLICY, default: { ...DEFAULT_POLICY.default, land: "off" } })).toBe(
      "idle",
    );
  });

  test("a pause wins over every step and scope", () => {
    const everything: Policy = {
      ...withScopes(solo),
      default: { author: "on", climb: "on", review: "on", publish: "off", land: "on" } as const,
    };
    expect(modeOf({ ...everything, paused: true })).toBe("paused");
  });
});

describe("permit", () => {
  test("the default policy allows nothing", () => {
    expect(permit(DEFAULT_POLICY, chains([]), task("ts-a"), "author")._tag).toBe("Denied");
    expect(permit(DEFAULT_POLICY, chains([]), task("ts-a"), "land")._tag).toBe("Denied");
  });

  test("a step on in the default is allowed for every task", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      default: { ...DEFAULT_POLICY.default, review: "on" },
    };
    expect(permit(policy, chains([]), task("ts-anything"), "review")).toEqual({
      _tag: "Run",
      scope: undefined,
    });
    expect(permit(policy, chains([]), task("ts-anything"), "land")._tag).toBe("Denied");
  });

  test("a step set to ask is Ask for every task no scope names", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      default: { ...DEFAULT_POLICY.default, review: "ask" },
    };
    expect(permit(policy, chains([]), task("ts-anything"), "review")).toEqual({
      _tag: "Ask",
      scope: undefined,
    });
    expect(permit(policy, chains([]), task("ts-anything"), "land")._tag).toBe("Denied");
  });

  test("the task's own mode takes effect before the ask", () => {
    const policy: Policy = {
      ...setScopeStep(DEFAULT_POLICY, "ts-solo", "review", "on"),
      default: { ...DEFAULT_POLICY.default, review: "ask" },
    };
    expect(permit(policy, chains([["ts-solo"]]), task("ts-solo"), "review")).toEqual({
      _tag: "Run",
      scope: "ts-solo",
    });
    expect(permit(policy, chains([["ts-other"]]), task("ts-other"), "review")._tag).toBe("Ask");
  });

  test("a scope can hold a step to off that the default runs", () => {
    const policy: Policy = {
      ...setScopeStep(DEFAULT_POLICY, "ts-solo", "land", "off"),
      default: { ...DEFAULT_POLICY.default, land: "on" },
    };
    expect(permit(policy, chains([["ts-solo"]]), task("ts-solo"), "land")._tag).toBe("Denied");
    expect(permit(policy, chains([["ts-other"]]), task("ts-other"), "land")._tag).toBe("Run");
  });

  test("pause denies an asked step too", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      paused: true,
      default: { ...DEFAULT_POLICY.default, review: "ask" },
    };
    expect(permit(policy, chains([]), task("ts-a"), "review")._tag).toBe("Denied");
  });

  test("pause denies every step, the default and the scopes alike", () => {
    const policy: Policy = {
      ...setScopeStep(DEFAULT_POLICY, "ts-solo", "author", "on"),
      paused: true,
      default: { author: "on", climb: "on", review: "on", publish: "off", land: "on" } as const,
    };
    expect(permit(policy, chains([["ts-solo"]]), task("ts-solo"), "author")._tag).toBe("Denied");
    expect(permit(policy, chains([]), task("ts-x"), "review")._tag).toBe("Denied");
  });

  test("the nearest epic's mode wins over an outer epic's, and the task's own over both", () => {
    const policy = setScopeStep(
      setScopeStep(setScopeStep(DEFAULT_POLICY, "outer", "author", "on"), "inner", "author", "off"),
      "ts-a",
      "author",
      "on",
    );
    const chain = chains([["ts-a", "inner", "outer"]]);
    expect(permit(policy, chain, task("ts-a"), "author")).toEqual({
      _tag: "Run",
      scope: "ts-a",
    });
    const underInner = chains([["ts-b", "inner", "outer"]]);
    expect(permit(policy, underInner, task("ts-b"), "author")).toEqual({
      _tag: "Denied",
    });
    const underOuter = chains([["ts-c", "outer"]]);
    expect(permit(policy, underOuter, task("ts-c"), "author")).toEqual({
      _tag: "Run",
      scope: "outer",
    });
    expect(modeForTask(policy, chainFor(underInner, "ts-b"), task("ts-b"), "author")).toEqual({
      mode: "off",
      scope: "inner",
    });
  });

  test("an epic with no tasks yet keeps its modes for the tasks filed under it later", () => {
    const policy = setScopeStep(DEFAULT_POLICY, "ep-1", "review", "on");
    // A task filed tomorrow walks the same chain: its own id, then the epic.
    expect(permit(policy, chains([["ts-new", "ep-1"]]), task("ts-new"), "review")).toEqual({
      _tag: "Run",
      scope: "ep-1",
    });
  });

  test("a chain the reading built nothing for still reads the task's own scope", () => {
    const policy = setScopeStep(DEFAULT_POLICY, "ts-solo", "land", "on");
    expect(permit(policy, new Map(), task("ts-solo"), "land")).toEqual({
      _tag: "Run",
      scope: "ts-solo",
    });
  });
});

describe("the writes", () => {
  test("setScopeStep sets one step on one scope, keeping the others", () => {
    const policy = setScopeStep(
      setScopeStep(DEFAULT_POLICY, "ts-a", "land", "on"),
      "ts-a",
      "review",
      "off",
    );
    expect(policy.scopes["ts-a"]).toEqual({ land: "on", review: "off" });
    expect(setScopeStep(policy, "ts-b", "author", "ask").scopes["ts-b"]).toEqual({
      author: "ask",
    });
  });

  test("clearScope drops one step, or the whole scope, and an emptied scope goes", () => {
    const policy = setScopeStep(
      setScopeStep(DEFAULT_POLICY, "ts-a", "land", "on"),
      "ts-a",
      "review",
      "off",
    );
    expect(clearScope(policy, "ts-a", "land").scopes["ts-a"]).toEqual({ review: "off" });
    expect(clearScope(clearScope(policy, "ts-a", "land"), "ts-a", "review").scopes).toEqual({});
    expect(clearScope(policy, "ts-gone", undefined)).toBe(policy);
  });
});

describe("scopeChainsOf", () => {
  test("asks the tracker once per epic, however many tasks sit under it", async () => {
    const asked: string[] = [];
    const epics: Record<string, { id: string; parent: Option.Option<string> }> = {
      inner: { id: "inner", parent: Option.some("outer") },
      outer: { id: "outer", parent: Option.none() },
    };
    const lookup = (id: string) => {
      asked.push(id);
      return Effect.succeed(Option.fromNullishOr(epics[id]) as Option.Option<Item>);
    };
    const tasks = ["a", "b", "c"].map((id) => ({ id, parent: Option.some("inner") }));
    const chainsOf = await Effect.runPromise(scopeChainsOf(tasks, lookup));
    expect(chainsOf.get("c")).toEqual(["c", "inner", "outer"]);
    expect(chainsOf.get("a")).toEqual(["a", "inner", "outer"]);
    expect([...asked].sort()).toEqual(["inner", "outer"]);
  });
});

describe("the cleanup write", () => {
  const scoped = withScopes({
    "ts-open": { land: "on" },
    "ts-done": { land: "on" },
    "ts-gone": { land: "on" },
  } as Policy["scopes"]);

  const lookup = (id: string) =>
    Effect.succeed(
      id === "ts-open"
        ? Option.some(item("in_progress"))
        : id === "ts-done"
          ? Option.some(item("done"))
          : Option.none(),
    );

  test("closedScopeIds names the closed and the gone", async () => {
    const closed = await Effect.runPromise(closedScopeIds(scoped, lookup));
    expect(closed).toEqual(["ts-done", "ts-gone"]);
  });

  test("dropClosedScopes drops them and keeps the open one", () => {
    expect(dropClosedScopes(scoped, new Set(["ts-done", "ts-gone"])).scopes).toEqual({
      "ts-open": { land: "on" },
    });
    expect(dropClosedScopes(DEFAULT_POLICY, new Set(["ts-done"]))).toEqual(DEFAULT_POLICY);
  });
});

describe("the policy file", () => {
  const folder = mkdtempSync(join(tmpdir(), "foreman-policy-test-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Fleet>) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(Layer.merge(BunServices.layer, callerFleet(false)))),
    );

  test("a missing file is the default policy", async () => {
    const read = await run(readPolicy(join(folder, "missing.json")));
    expect(read.policy).toEqual(DEFAULT_POLICY);
    expect(read.error).toBeUndefined();
  });

  test("a file that does not decode pauses the fleet and says why", async () => {
    const path = join(folder, "broken.json");
    writeFileSync(path, `{ "slots": "many" }`);
    const read = await run(readPolicy(path));
    expect(read.policy.paused).toBe(true);
    expect(read.error).toContain("does not decode");
  });

  test("an update writes the change whole and leaves no temporary file", async () => {
    const path = join(folder, "policy.json");
    await run(updatePolicy(path, (policy) => ({ ...policy, slots: 5 })));
    await run(updatePolicy(path, (policy) => ({ ...policy, paused: true })));
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.slots).toBe(5);
    expect(written.paused).toBe(true);
    expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("an update starts over when the file changed under it", async () => {
    const path = join(folder, "raced.json");
    writeFileSync(path, JSON.stringify({ slots: 2 }));
    let calls = 0;
    await run(
      updatePolicy(path, (policy) => {
        calls += 1;
        // Another writer changes the file after this one read it, once.
        if (calls === 1) writeFileSync(path, JSON.stringify({ slots: 2, paused: true }));
        return { ...policy, slots: 4 };
      }),
    );
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(calls).toBe(2);
    // The other writer's pause survives, and this writer's change is on top.
    expect(written).toMatchObject({ slots: 4, paused: true });
  });

  test("an update from a fleet worker is refused and leaves the file as it was", async () => {
    // A no-op change still rewrites a file whose text is not the current
    // encoding (an older shape, an unknown key), which is how a worker's
    // checkout migrates the live file; the refusal must come before the read.
    const path = join(folder, "worker.json");
    const before = JSON.stringify({ slots: 2, grants: { "ts-live": { land: "on" } } });
    writeFileSync(path, before);
    const result = await Effect.runPromise(
      Effect.flip(updatePolicy(path, (policy) => policy)).pipe(
        Effect.provide(Layer.merge(BunServices.layer, callerFleet(true))),
      ),
    );
    expect(result._tag).toBe("PolicyError");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("an update refuses a file that does not decode", async () => {
    const path = join(folder, "refused.json");
    writeFileSync(path, "not json");
    const result = await run(Effect.flip(updatePolicy(path, (policy) => policy)));
    expect(result._tag).toBe("PolicyError");
    expect(readFileSync(path, "utf8")).toBe("not json");
  });
});

describe("per-project settings", () => {
  const onFor = (project: string, steps: Policy["projects"][string]["steps"]): Policy => ({
    ...DEFAULT_POLICY,
    projects: { [project]: { steps } },
  });

  test("a project override wins over the default, in both directions", () => {
    const policy: Policy = {
      ...onFor("alpha", { author: "on" }),
      default: { ...DEFAULT_POLICY.default, review: "on" },
    };
    expect(permit(policy, chains([]), task("ts-x", "alpha"), "author")._tag).toBe("Run");
    expect(permit(policy, chains([]), task("ts-x", "beta"), "author")._tag).toBe("Denied");
    const quiet = {
      ...policy,
      projects: { alpha: { steps: { review: "off" as const } } },
    };
    expect(permit(quiet, chains([]), task("ts-x", "alpha"), "review")._tag).toBe("Denied");
    expect(permit(quiet, chains([]), task("ts-x", "beta"), "review")._tag).toBe("Run");
  });

  test("an override to ask holds the project's task for approval", () => {
    expect(
      permit(onFor("alpha", { land: "ask" }), chains([]), task("ts-x", "alpha"), "land")._tag,
    ).toBe("Ask");
  });

  test("an unset project follows the default", () => {
    const policy: Policy = {
      ...onFor("alpha", { author: "off" }),
      default: { ...DEFAULT_POLICY.default, author: "on" },
    };
    expect(permit(policy, chains([]), task("ts-x", "gamma"), "author")._tag).toBe("Run");
    expect(permit(policy, chains([]), task("ts-x", "alpha"), "climb")._tag).toBe("Denied");
  });

  test("a paused project denies every step, even one a scope sets on", () => {
    const policy: Policy = {
      ...setScopeStep(DEFAULT_POLICY, "ts-solo", "land", "on"),
      default: { ...DEFAULT_POLICY.default, author: "on" },
      projects: { alpha: { paused: true } },
    };
    expect(permit(policy, chains([["ts-solo"]]), task("ts-solo", "alpha"), "land")._tag).toBe(
      "Denied",
    );
    expect(permit(policy, chains([]), task("ts-x", "alpha"), "author")._tag).toBe("Denied");
    expect(permit(policy, chains([["ts-solo"]]), task("ts-solo", "beta"), "land")).toEqual({
      _tag: "Run",
      scope: "ts-solo",
    });
  });

  test("the global pause wins over a project that is running", () => {
    const policy = { ...onFor("alpha", { author: "on" }), paused: true };
    expect(permit(policy, chains([]), task("ts-x", "alpha"), "author")._tag).toBe("Denied");
    expect(modeOf(policy)).toBe("paused");
  });

  test("modeOf is running with only a project override on", () => {
    expect(modeOf(onFor("alpha", { author: "on" }))).toBe("running");
    expect(modeOf(onFor("alpha", { author: "ask" }))).toBe("running");
  });

  test("modeOf is idle when overrides are off or their project is paused", () => {
    expect(modeOf(onFor("alpha", { author: "off" }))).toBe("idle");
    expect(
      modeOf({ ...DEFAULT_POLICY, projects: { alpha: { paused: true, steps: { author: "on" } } } }),
    ).toBe("idle");
  });

  test("edits set, pause, resume and clear one project, dropping an emptied entry", () => {
    let policy = setProjectStep(DEFAULT_POLICY, "alpha", "author", "on");
    policy = setProjectStep(policy, "alpha", "land", "ask");
    policy = pauseProject(policy, "alpha", true);
    expect(policy.projects).toEqual({
      alpha: { paused: true, steps: { author: "on", land: "ask" } },
    });
    expect(pauseProject(policy, "alpha", false).projects["alpha"]?.paused).toBeUndefined();
    expect(clearProject(policy, "alpha").projects).toEqual({});
    expect(pauseProject(DEFAULT_POLICY, "alpha", false).projects).toEqual({});
  });

  test("a policy file without projects decodes with none", async () => {
    const decoded = await Effect.runPromise(
      S.decodeEffect(S.fromJsonString(Policy))(JSON.stringify({ slots: 2 })),
    );
    expect(decoded.projects).toEqual({});
  });

  test("a policy file that names no publish step reads it as off", async () => {
    const decoded = await Effect.runPromise(
      S.decodeEffect(S.fromJsonString(Policy))(
        JSON.stringify({ default: { author: "on", climb: "on", review: "on", land: "on" } }),
      ),
    );
    expect(decoded.default.publish).toBe("off");
  });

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
});

describe("setProjectTracker", () => {
  const place = { team: "ENG", project: "Foreman" };

  test("stores the Linear place with linear, keeps it on clear, and drops it on another tracker", () => {
    const linear = setProjectTracker(DEFAULT_POLICY, "alpha", "linear", place);
    expect(linear.projects).toEqual({ alpha: { tracker: "linear", linear: place } });
    expect(clearProject(setProjectStep(linear, "alpha", "land", "ask"), "alpha").projects).toEqual(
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
    // Without a start the first tick could not tell a new schedule from one
    // that was off while its slots passed.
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
    // A landed cadence with a command would decode to a filing that silently
    // drops the command, so the fields of the other action fail the member.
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
    // The union would otherwise take one member and silently drop the other
    // cadence, so each kind refuses the other's field.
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
      setProjectStep(addSchedule(DEFAULT_POLICY, "alpha", retro), "alpha", "author", "on"),
      "alpha",
    );
    expect(policy.projects).toEqual({ alpha: { schedules: [retro] } });
  });

  test("a schedule survives a write and a read when unknown fields are dropped", async () => {
    const folder = mkdtempSync(join(tmpdir(), "foreman-schedule-"));
    const path = join(folder, "policy.json");
    try {
      writeFileSync(
        path,
        JSON.stringify({
          slots: 2,
          default: { author: "on", climb: "on", review: "on", land: "on" },
          projects: {
            alpha: {
              schedules: [{ ...retro, mystery: true }],
              leftover: "gone",
            },
          },
        }),
      );
      const read = await Effect.runPromise(
        readPolicy(path).pipe(Effect.provide(BunServices.layer)),
      );
      expect(schedulesOf(read.policy, "alpha")).toEqual([retro]);
      await Effect.runPromise(
        updatePolicy(path, (policy) =>
          addSchedule(policy, "alpha", { ...retro, every: { landed: 7 } }),
        ).pipe(Effect.provide(Layer.merge(BunServices.layer, callerFleet(false)))),
      );
      const again = await Effect.runPromise(
        readPolicy(path).pipe(Effect.provide(BunServices.layer)),
      );
      expect(schedulesOf(again.policy, "alpha")).toEqual([{ ...retro, every: { landed: 7 } }]);
      expect(JSON.parse(readFileSync(path, "utf8")).projects.alpha.leftover).toBeUndefined();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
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

describe("the operator's order", () => {
  const lookup = (statuses: Record<string, string>) => (id: string) =>
    Effect.succeed(
      id in statuses ? Option.some({ status: statuses[id] } as Item) : Option.none<Item>(),
    );

  test("setNext keeps the order and drops repeats; no ids clears it", () => {
    const set = setNext(DEFAULT_POLICY, ["ts-b", "ts-a", "ts-b"]);
    expect(set.next).toEqual(["ts-b", "ts-a"]);
    expect(setNext(set, []).next).toEqual([]);
  });

  test("an id is spent once its task started, closed or is gone", async () => {
    const policy = setNext(DEFAULT_POLICY, ["open", "started", "done", "missing"]);
    const spent = await Effect.runPromise(
      spentNextIds(policy, lookup({ open: "open", started: "in_progress", done: "done" })),
    );
    expect(spent).toEqual(["started", "done", "missing"]);
    expect(dropNext(policy, new Set(spent)).next).toEqual(["open"]);
  });
});
