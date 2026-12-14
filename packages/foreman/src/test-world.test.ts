import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Effect } from "effect";
import {
  applyEnvironment,
  closeWorld,
  dockerRemovalPlan,
  openWorld,
  withEnvironment,
  worldEnvironment,
} from "./test-world.ts";
import { runInWorld } from "./test-run-command.ts";

describe("worldEnvironment", () => {
  test("points the core, the XDG folders and TMPDIR at the world's own paths", () => {
    const world = { id: "abc", session: "test-abc", scratch: "/s", volumesBefore: null };
    const env = worldEnvironment(world);
    expect(env.HC_SESSION).toBe("test-abc");
    expect(env.FOREMAN_TEST_RUN).toBe("abc");
    expect(env.TMPDIR).toBe("/s/tmp");
    expect(env.XDG_CONFIG_HOME).toBe("/s/config");
    expect(env.XDG_DATA_HOME).toBe("/s/data");
    expect(env.XDG_STATE_HOME).toBe("/s/state");
  });

  test("removes the variables that point at the operator's own terminal", () => {
    const world = { id: "abc", session: "test-abc", scratch: "/s", volumesBefore: null };
    const inherited = {
      HC_TERMINAL_ID: "t8",
      HC_TERMINAL_SOCKET: "/run/x",
      HC_SCOPE: "s",
      PATH: "/bin",
    };
    const merged = withEnvironment(inherited, worldEnvironment(world));
    expect(merged).not.toHaveProperty("HC_TERMINAL_ID");
    expect(merged).not.toHaveProperty("HC_TERMINAL_SOCKET");
    expect(merged).not.toHaveProperty("HC_SCOPE");
    expect(merged.PATH).toBe("/bin");
    expect(merged.HC_SESSION).toBe("test-abc");
  });
});

describe("dockerRemovalPlan", () => {
  const before = new Set(["ops-dev-valkey"]);

  test("removes a labeled volume and a volume the run's containers mounted fresh", () => {
    expect(
      dockerRemovalPlan({
        labeledVolumes: ["run-data"],
        mountedVolumes: ["anon-implicit"],
        volumesBefore: before,
      }).sort(),
    ).toEqual(["anon-implicit", "run-data"]);
  });

  test("keeps a volume that existed before the run, even when the run mounted it", () => {
    expect(
      dockerRemovalPlan({
        labeledVolumes: [],
        mountedVolumes: ["ops-dev-valkey"],
        volumesBefore: before,
      }),
    ).toEqual([]);
  });
});

describe("openWorld and closeWorld", () => {
  test("a world's scratch folder exists until it closes, and closing leaves nothing", async () => {
    const world = openWorld();
    expect(existsSync(world.scratch)).toBe(true);
    expect(world.session).toBe(`test-${world.id}`);
    // A run that never started a core: stop reports nothing to stop, which is clean.
    expect(await closeWorld(world)).toEqual([]);
    expect(existsSync(world.scratch)).toBe(false);
  });

  test("closing refuses a session that is not a run's own", async () => {
    const world = openWorld();
    try {
      expect.assertions(1);
      await closeWorld({ ...world, session: "default" }).catch((cause) => {
        expect(String(cause)).toContain("refusing");
      });
    } finally {
      await closeWorld(world);
    }
  });
});

describe("runInWorld", () => {
  test("runs the command with the world's environment and returns its status", async () => {
    const world = openWorld();
    try {
      const code = await Effect.runPromise(
        runInWorld(
          [
            "sh",
            "-c",
            'test "$HC_SESSION" = "test-$FOREMAN_TEST_RUN" && test "$TMPDIR" = "' +
              world.scratch +
              '/tmp" && exit 3',
          ],
          world,
        ),
      );
      expect(code).toBe(3);
    } finally {
      await closeWorld(world);
    }
  });
});

describe("applyEnvironment", () => {
  test("sets the values and removes the undefined ones", () => {
    process.env.TEST_WORLD_KEEP = "old";
    process.env.TEST_WORLD_DROP = "old";
    applyEnvironment({ TEST_WORLD_KEEP: "new", TEST_WORLD_DROP: undefined });
    expect(process.env.TEST_WORLD_KEEP).toBe("new");
    expect(process.env).not.toHaveProperty("TEST_WORLD_DROP");
    delete process.env.TEST_WORLD_KEEP;
  });
});
