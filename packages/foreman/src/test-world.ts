import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  const id = randomBytes(5).toString("hex");
  const scratch = mkdtempSync(join(tmpdir(), `foreman-test-${id}-`));
  for (const dir of ["tmp", "config", "data", "state"]) mkdirSync(join(scratch, dir));
  return {
    id,
    session: `test-${id}`,
    scratch,
    volumesBefore: dockerVolumeNames(),
  };
};

export const worldEnvironment = (world: World): Environment => ({
  ...Object.fromEntries(UNSET_FOR_WORLD.map((key) => [key, undefined])),
  HC_SESSION: world.session,
  FOREMAN_TEST_RUN: world.id,
  TMPDIR: join(world.scratch, "tmp"),
  XDG_CONFIG_HOME: join(world.scratch, "config"),
  XDG_DATA_HOME: join(world.scratch, "data"),
  XDG_STATE_HOME: join(world.scratch, "state"),
});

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

const dockerVolumeNames = (): ReadonlySet<string> | null => {
  const result = Bun.spawnSync(["docker", "volume", "ls", "-q"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) return null;
  return new Set(result.stdout.toString().split("\n").filter(Boolean));
};

const hcCommand = async (session: string, args: ReadonlyArray<string>) => {
  const child = Bun.spawn(["hc", ...args], {
    env: withEnvironment(process.env, {
      ...Object.fromEntries(UNSET_FOR_WORLD.map((key) => [key, undefined])),
      HC_SESSION: session,
    }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
};

const docker = async (
  args: ReadonlyArray<string>,
): Promise<{ code: number; out: string; err: string }> => {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
};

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
