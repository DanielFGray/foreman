import { describe, expect, it, test } from "@effect/vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { BunServices } from "@effect/platform-bun";
import { gitAnswer } from "./repository.ts";
import {
  applyEnvironment,
  closeWorld,
  dockerRemovalPlan,
  openWorld,
  withEnvironment,
  worldEnvironment,
} from "./test-world.ts";
import { runInWorld } from "./test-run-command.ts";

/** A world that closes when the test ends. */
const scopedWorld = Effect.acquireRelease(Effect.sync(openWorld), (world) => closeWorld(world));

describe("worldEnvironment", () => {
  test("points the core, the XDG folders and TMPDIR at the world's own paths", () => {
    const world = {
      id: "abc",
      session: "test-abc",
      scratch: "/s",
      volumesBefore: null,
      browsers: "/b",
    };
    const env = worldEnvironment(world);
    expect(env.HC_SESSION).toBe("test-abc");
    expect(env.FOREMAN_TEST_RUN).toBe("abc");
    expect(env.TMPDIR).toBe("/s/tmp");
    expect(env.HOME).toBe("/s");
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/b");
    expect(env.XDG_CONFIG_HOME).toBe("/s/config");
    expect(env.XDG_DATA_HOME).toBe("/s/data");
    expect(env.FOREMAN_WORKTREES).toBe("/s/worktrees");
    expect(env.XDG_STATE_HOME).toBe("/s/state");
  });

  test("gives git a config of the world's own, so the operator's hooks never reach a scratch repo", () => {
    const world = {
      id: "abc",
      session: "test-abc",
      scratch: "/s",
      volumesBefore: null,
      browsers: "/b",
    };
    const env = worldEnvironment(world);
    expect(env.GIT_CONFIG_GLOBAL).toBe("/s/gitconfig");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  it.live(
    "a scratch repo commits under the world, whatever hook the operator's git config runs",
    () =>
      Effect.gen(function* () {
        const world = yield* scopedWorld;
        // The operator's own config, the file git reads when no config is named:
        // a pre-commit hook that fails, as a scanner does when it cannot start
        // inside the world. The world's HOME is the scratch, so this is that file.
        writeFileSync(
          join(world.scratch, ".gitconfig"),
          '[hook "refuse"]\n\tevent = pre-commit\n\tcommand = false\n',
        );
        const env = withEnvironment(process.env, worldEnvironment(world));
        const repo = join(world.scratch, "tmp", "repo");
        mkdirSync(repo);
        yield* gitAnswer(repo, ["init", "-q"], env);
        // git also inherits this process's own world, so the config it reads is
        // named here: the inner world's file, not the outer one's.
        const origin = yield* gitAnswer(
          repo,
          ["config", "--show-origin", "--get", "user.email"],
          env,
        );
        expect(origin.stdout).toContain(`file:${join(world.scratch, "gitconfig")}`);
        const commit = yield* gitAnswer(
          repo,
          ["commit", "-q", "--allow-empty", "-m", "first"],
          env,
        );
        expect(commit.stderr).toBe("");
        expect(commit.exitCode).toBe(0);

        // The same commit with GIT_CONFIG_GLOBAL removed: git reads the
        // operator's file, the hook refuses, and the identity comes from the
        // environment so that the hook is the only thing that can fail it.
        // gitAnswer cannot do this: it merges its env over the process's own,
        // which still names the world's file. Bun.spawnSync takes the env whole.
        const outside = withEnvironment(process.env, {
          ...worldEnvironment(world),
          GIT_CONFIG_GLOBAL: undefined,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        });
        const refused = Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", "second"], {
          cwd: repo,
          env: outside,
          stderr: "pipe",
        });
        expect(refused.exitCode).not.toBe(0);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  test("removes every store variable an inherited environment holds, so a child reads the world's stores", () => {
    const world = {
      id: "abc",
      session: "test-abc",
      scratch: "/s",
      volumesBefore: null,
      browsers: "/b",
    };
    const stores = [
      "FOREMAN_POLICY",
      "FOREMAN_PIPELINES",
      "FOREMAN_DRAFTS",
      "FOREMAN_COMMANDS",
      "FOREMAN_CONFIG",
      "FOREMAN_FLOOR_LAYOUT",
      "FOREMAN_STATE",
    ];
    const inherited = Object.fromEntries(stores.map((key) => [key, `/operator/${key}`]));
    const merged = withEnvironment(inherited, worldEnvironment(world));
    for (const key of stores) expect(merged).not.toHaveProperty(key);
  });

  test("removes the variables that point at the operator's own terminal", () => {
    const world = {
      id: "abc",
      session: "test-abc",
      scratch: "/s",
      volumesBefore: null,
      browsers: "/b",
    };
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
  it.live("a world's scratch folder exists until it closes, and closing leaves nothing", () =>
    Effect.gen(function* () {
      const world = openWorld();
      expect(existsSync(world.scratch)).toBe(true);
      expect(world.session).toBe(`test-${world.id}`);
      // A run that never started a core: stop reports nothing to stop, which is clean.
      expect(yield* closeWorld(world)).toEqual([]);
      expect(existsSync(world.scratch)).toBe(false);
    }),
  );

  it.live("closing refuses a session that is not a run's own", () =>
    Effect.gen(function* () {
      const world = yield* scopedWorld;
      const refused = yield* Effect.exit(closeWorld({ ...world, session: "default" }));
      expect(String(refused)).toContain("refusing");
    }),
  );
});

describe("runInWorld", () => {
  it.live("runs the command with the world's environment and returns its status", () =>
    Effect.gen(function* () {
      const world = yield* scopedWorld;
      const code = yield* runInWorld(
        [
          "sh",
          "-c",
          'test "$HC_SESSION" = "test-$FOREMAN_TEST_RUN" && test "$TMPDIR" = "' +
            world.scratch +
            '/tmp" && exit 3',
        ],
        world,
      );
      expect(code).toBe(3);
    }),
  );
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
