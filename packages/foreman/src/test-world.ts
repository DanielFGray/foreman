import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One test run's world: an hc core of its own, scratch folders for every place
 * the tests write, and a run label on the Docker resources they create.
 * `openWorld` makes it and `closeWorld` tears it down, whatever the outcome of
 * the run. Both the bun preload and `foreman test-run` use it
 * (docs/design/hermetic-tests.md).
 */

/** The label every Docker resource of a run carries, with the run id as its value. */
export const RUN_LABEL = "foreman.test-run";

/** Variables a run must not inherit: they point at the operator's own terminal. */
const UNSET_FOR_WORLD = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"];

export interface World {
  readonly id: string;
  /** The hc session the run's core listens on. Always `test-<id>`. */
  readonly session: string;
  readonly scratch: string;
  /**
   * The named Docker volumes that existed when the run opened. Null when
   * Docker was not reachable then, so the run has no Docker resources to track.
   */
  readonly volumesBefore: ReadonlySet<string> | null;
}

/** A variable to set (a string) or remove (undefined) for a child process. */
export type Environment = Readonly<Record<string, string | undefined>>;

export const openWorld = (): World => {
  // Probed before the scratch folder exists, so a probe that throws leaks nothing.
  const volumesBefore = dockerVolumeNames();
  const id = randomBytes(5).toString("hex");
  const scratch = mkdtempSync(join(tmpdir(), `foreman-test-${id}-`));
  for (const dir of ["tmp", "config", "data", "state"]) mkdirSync(join(scratch, dir));
  writeFileSync(gitConfigOf(scratch), WORLD_GIT_CONFIG);
  return { id, session: `test-${id}`, scratch, volumesBefore };
};

export const worldEnvironment = (world: World): Environment => ({
  ...Object.fromEntries(UNSET_FOR_WORLD.map((key) => [key, undefined])),
  HC_SESSION: world.session,
  FOREMAN_TEST_RUN: world.id,
  TMPDIR: join(world.scratch, "tmp"),
  TASKS_DB: join(world.scratch, "tasks.db"),
  XDG_CONFIG_HOME: join(world.scratch, "config"),
  XDG_DATA_HOME: join(world.scratch, "data"),
  XDG_STATE_HOME: join(world.scratch, "state"),
  GIT_CONFIG_GLOBAL: gitConfigOf(world.scratch),
  GIT_CONFIG_NOSYSTEM: "1",
  TASKS_DB: join(world.scratch, "tasks.db"),
});

/**
 * The only git config a run reads. The operator's global and system configs
 * can run hooks on every commit (`hook.<name>.event`), and a hook that cannot
 * start inside the world refuses each commit a test makes. Scratch repos need
 * only an identity to commit.
 */
const WORLD_GIT_CONFIG = "[user]\n\tname = foreman test\n\temail = test@example.com\n";

const gitConfigOf = (scratch: string): string => join(scratch, "gitconfig");

/** The store and config variables a test process must not inherit from the operator. */
const STORE_VARIABLES = [
  "FOREMAN_POLICY",
  "FOREMAN_PIPELINES",
  "FOREMAN_DRAFTS",
  "FOREMAN_COMMANDS",
  "FOREMAN_CONFIG",
  "FOREMAN_FLOOR_LAYOUT",
  "FOREMAN_STATE",
];

/**
 * Opens a world and makes this process use it: the variables of
 * `worldEnvironment` are set and the operator's store variables removed. The
 * bun preload and the vitest global setup both call it, and each process
 * calls it once.
 */
export const enterWorld = (): World => {
  const world = openWorld();
  for (const key of STORE_VARIABLES) delete process.env[key];
  applyEnvironment(worldEnvironment(world));
  return world;
};

/** Sets the variables of `env` in this process, removing the ones it marks undefined. */
export const applyEnvironment = (env: Environment): void => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

/** Applies `overrides` to `base`, removing each key whose value is undefined. */
export const withEnvironment = (
  base: Record<string, string | undefined>,
  overrides: Environment,
): Record<string, string> => {
  const merged: Record<string, string | undefined> = { ...base, ...overrides };
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
};

/**
 * Stops the run's core and removes what the run left: its labeled Docker
 * containers, networks and volumes, the volumes its containers mounted that
 * did not exist before the run, and its scratch folder. Each step runs even
 * when an earlier one failed. Returns one line per thing it could not remove;
 * an empty list means the run left nothing behind.
 */
export const closeWorld = async (world: World): Promise<Array<string>> => {
  const problems: Array<string> = [];
  const stop = await stopCore(world.session);
  if (stop !== null) problems.push(stop);
  if (world.volumesBefore !== null) {
    problems.push(...(await removeDockerResources(world)));
  }
  if (existsSync(world.scratch)) {
    try {
      rmSync(world.scratch, { recursive: true, force: true });
    } catch (cause) {
      problems.push(`scratch ${world.scratch}: ${String(cause)}`);
    }
    if (existsSync(world.scratch)) problems.push(`scratch ${world.scratch} is still there`);
  }
  return problems;
};

/**
 * Stops the core of `session`. A session that never started has no core, and
 * hc reports that as not stopped, which is not a failure. Refuses any name but
 * a run's own, so the operator's core cannot be stopped from here.
 */
const stopCore = async (session: string): Promise<string | null> => {
  if (!session.startsWith("test-")) throw new Error(`refusing to stop hc session "${session}"`);
  // Without hc on PATH no core can be running, so there is nothing to stop.
  if (Bun.which("hc") === null) return null;
  // Its stdout says `stopped:true` or `stopped:false`; both are success.
  const result = await hcCommand(session, ["server", "stop"]);
  if (result.code !== 0)
    return `hc session ${session}: hc server stop exited ${result.code}: ${result.err.trim()}`;
  return null;
};

/**
 * What to remove, given what the run's labeled containers mount and what
 * exists. A named volume a container mounts is the run's only if it was made
 * after the run opened; one that existed before belongs to someone else, so
 * it is kept even when this run mounted it.
 */
export const dockerRemovalPlan = (input: {
  readonly labeledVolumes: ReadonlyArray<string>;
  readonly mountedVolumes: ReadonlyArray<string>;
  readonly volumesBefore: ReadonlySet<string>;
}): Array<string> => {
  const fresh = input.mountedVolumes.filter((name) => !input.volumesBefore.has(name));
  return [...new Set([...input.labeledVolumes, ...fresh])];
};

/** The named volumes now, or null when docker is absent or its daemon does not answer. */
const dockerVolumeNames = (): ReadonlySet<string> | null => {
  if (Bun.which("docker") === null) return null;
  const result = Bun.spawnSync(["docker", "volume", "ls", "-q"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) return null;
  return new Set(result.stdout.toString().split("\n").filter(Boolean));
};

type Outcome = { code: number; out: string; err: string };

/**
 * Runs a command to its end. A command that cannot start (not on PATH) gives
 * status 127 and its reason on stderr, so a caller reports it instead of throwing.
 */
const runCommand = async (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> | undefined,
): Promise<Outcome> => {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([...argv], { env, stdout: "pipe", stderr: "pipe" });
  } catch (cause) {
    return { code: 127, out: "", err: String(cause) };
  }
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
};

const hcCommand = (session: string, args: ReadonlyArray<string>): Promise<Outcome> =>
  runCommand(
    ["hc", ...args],
    withEnvironment(process.env, {
      ...Object.fromEntries(UNSET_FOR_WORLD.map((key) => [key, undefined])),
      HC_SESSION: session,
    }),
  );

const docker = (args: ReadonlyArray<string>): Promise<Outcome> =>
  runCommand(["docker", ...args], undefined);

const lines = (text: string): Array<string> => text.split("\n").filter(Boolean);

const removeDockerResources = async (world: World): Promise<Array<string>> => {
  const problems: Array<string> = [];
  const label = `label=${RUN_LABEL}=${world.id}`;
  const listed = async (args: ReadonlyArray<string>) => {
    const result = await docker(args);
    if (result.code !== 0) {
      problems.push(`docker ${args.join(" ")}: ${result.err.trim()}`);
      return null;
    }
    return lines(result.out);
  };

  const containers = await listed(["ps", "-aq", "--filter", label]);
  let mounted: Array<string> = [];
  if (containers !== null && containers.length > 0) {
    // The mounts are read before removal: `rm -v` drops only anonymous volumes,
    // so a named volume the run created needs its name from here.
    const inspected = await docker([
      "inspect",
      "-f",
      '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{"\\n"}}{{end}}{{end}}',
      ...containers,
    ]);
    if (inspected.code === 0) mounted = lines(inspected.out);
    else problems.push(`docker inspect: ${inspected.err.trim()}`);
    const removed = await docker(["rm", "-fv", ...containers]);
    if (removed.code !== 0) problems.push(`docker rm: ${removed.err.trim()}`);
  }

  const networks = await listed(["network", "ls", "-q", "--filter", label]);
  if (networks !== null && networks.length > 0) {
    const removed = await docker(["network", "rm", ...networks]);
    if (removed.code !== 0) problems.push(`docker network rm: ${removed.err.trim()}`);
  }

  const labeledVolumes = await listed(["volume", "ls", "-q", "--filter", label]);
  const volumes = dockerRemovalPlan({
    labeledVolumes: labeledVolumes ?? [],
    mountedVolumes: mounted,
    volumesBefore: world.volumesBefore ?? new Set(),
  });
  if (volumes.length > 0) {
    const removed = await docker(["volume", "rm", ...volumes]);
    if (removed.code !== 0) problems.push(`docker volume rm: ${removed.err.trim()}`);
  }
  return problems;
};
