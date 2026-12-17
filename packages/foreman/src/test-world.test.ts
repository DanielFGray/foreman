import { describe, expect, test } from "@effect/vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  test("gives git a config of the world's own, so the operator's hooks never reach a scratch repo", () => {
    const world = { id: "abc", session: "test-abc", scratch: "/s", volumesBefore: null };
    const env = worldEnvironment(world);
    expect(env.GIT_CONFIG_GLOBAL).toBe("/s/gitconfig");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  test("a scratch repo commits under the world, whatever hook the operator's git config runs", async () => {
    const world = openWorld();
    const home = mkdtempSync(join(tmpdir(), "foreman-operator-home-"));
    try {
      // The operator's own config: a pre-commit hook that fails, as a scanner
      // does when it cannot start inside the world, and no identity.
      writeFileSync(
        join(home, ".gitconfig"),
        '[hook "refuse"]\n\tevent = pre-commit\n\tcommand = false\n',
      );
      const env = withEnvironment({ PATH: process.env.PATH, HOME: home }, worldEnvironment(world));
      const repo = join(world.scratch, "tmp", "repo");
      mkdirSync(repo);
      const git = (...args: string[]) =>
        Bun.spawnSync(["git", ...args], { cwd: repo, env, stderr: "pipe" });
      git("init", "-q");
      const commit = git("commit", "-q", "--allow-empty", "-m", "first");
      expect(commit.stderr.toString()).toBe("");
      expect(commit.exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await Effect.runPromise(closeWorld(world));
    }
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
    expect(await Effect.runPromise(closeWorld(world))).toEqual([]);
    expect(existsSync(world.scratch)).toBe(false);
  });

  test("closing refuses a session that is not a run's own", async () => {
    const world = openWorld();
    try {
      expect.assertions(1);
      await Effect.runPromise(closeWorld({ ...world, session: "default" })).catch((cause) => {
        expect(String(cause)).toContain("refusing");
      });
    } finally {
      await Effect.runPromise(closeWorld(world));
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
      await Effect.runPromise(closeWorld(world));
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

describe("a machine without docker or hc", () => {
  // Runs the world in a child process whose PATH holds only bun: the parent's
  // PATH has docker and hc, so only a child can see them missing.
  test("opens and closes a world with no leftovers, and volumesBefore is null", async () => {
    const bin = mkdtempSync(join(tmpdir(), "foreman-test-path-"));
    try {
      symlinkSync(process.execPath, join(bin, "bun"));
      const script = `
        const { Effect } = await import("effect");
        const { openWorld, closeWorld } = await import(${JSON.stringify(join(import.meta.dirname, "test-world.ts"))});
        const world = openWorld();
        const problems = await Effect.runPromise(closeWorld(world));
        console.log(JSON.stringify({ volumesBefore: world.volumesBefore === null, problems, scratch: world.scratch, exists: require("node:fs").existsSync(world.scratch) }));
      `;
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: { PATH: bin, HOME: bin, TMPDIR: bin },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);
      const result = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
      expect(result.volumesBefore).toBe(true);
      expect(result.problems).toEqual([]);
      expect(result.exists).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
