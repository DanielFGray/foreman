/**
 * Node-side browser commands for the page tests. A test calls
 * `commands.startUiServer(location.origin)`, so the UI server trusts the exact
 * origin of the page vitest opened, whatever port vitest chose for it. Passing
 * the port again restarts the server where it was, for the reconnect test.
 */
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { BrowserCommand } from "vitest/node";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import type { Policy } from "foreman/policy";
import { readPolicy } from "foreman/policy-file";
import { freePort } from "../../src/fixtures.ts";

const serverScript = fileURLToPath(new URL("./ui-server-process.ts", import.meta.url));

let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
/** The fixture folder the child writes its policy file into. */
let fixtureFolder: string | undefined;

/** Resolves with the child's port and folder once it prints its ready line; keeps draining stdout after that. */
const waitForReady = async (
  stdout: ReadableStream<Uint8Array>,
): Promise<{ port: number; folder: string }> => {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let ready = readyIn(text);
  while (ready === undefined) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`UI server process exited before it was ready:\n${text}`);
    text += decoder.decode(value);
    ready = readyIn(text);
  }
  void (async () => {
    while (!(await reader.read()).done) {
      // drain, so the child never blocks on a full pipe
    }
  })();
  return ready;
};

/** The port and folder on the child's ready line, once the line is there. */
const readyIn = (text: string): { port: number; folder: string } | undefined => {
  const [, port, folder] = /ui-server ready (\d+) (\S+)/.exec(text) ?? [];
  return port === undefined || folder === undefined ? undefined : { port: Number(port), folder };
};

/** Starts the UI server in a child process and returns its port. */
/**
 * Starts the fixture UI server. With `terminal`, the server's floor carries one
 * task placed on the `author` block, running in that hc terminal.
 */
export const startUiServer: BrowserCommand<
  [origin: string, port?: number, terminal?: string],
  number
> = async (_context, origin, port, terminal) => {
  if (child !== undefined) throw new Error("UI server is already running");
  const listenPort = port ?? (await freePort());
  const args = [String(listenPort), origin, ...(terminal === undefined ? [] : [terminal])];
  const proc = Bun.spawn([process.execPath, serverScript, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const ready = await waitForReady(proc.stdout);
  child = proc;
  fixtureFolder = ready.folder;
  return ready.port;
};

export const stopUiServer: BrowserCommand<[], void> = async () => {
  if (child === undefined) return;
  child.kill();
  await child.exited;
  child = undefined;
  fixtureFolder = undefined;
};

/** The policy the UI server wrote, as the dispatcher would read it: the default when there is no file yet. */
export const storedPolicy: BrowserCommand<[], Policy> = () =>
  onFixtures((folder) =>
    readPolicy(join(folder, "policy.json")).pipe(Effect.map((read) => read.policy)),
  );

/**
 * Reads or rewrites a file in the folder the UI server writes, through
 * foreman's own readers, so a fixture decodes as the dispatcher decodes it.
 */
const onFixtures = <A, E>(use: (folder: string) => Effect.Effect<A, E, BunServices.BunServices>) =>
  fixtureFolder === undefined
    ? Promise.reject(new Error("UI server is not running"))
    : Effect.runPromise(use(fixtureFolder).pipe(Effect.provide(BunServices.layer)));

/** The plugin host test process, if one is running. */
let pluginHost: ReturnType<typeof Bun.spawn> | undefined;

/**
 * Starts a plugin host with the test HUD view, admitting `origin` (the page
 * vitest opened). Resolves with its port once the host prints `ready`.
 */
export const startPluginHost: BrowserCommand<[origin: string], number> = async (
  _context,
  origin,
) => {
  if (pluginHost !== undefined) throw new Error("plugin host is already running");
  const port = await freePort();
  const proc = Bun.spawn(
    [
      process.execPath,
      fileURLToPath(new URL("./hud-plugin-process.ts", import.meta.url)),
      String(port),
      origin,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("ready")) {
    const { done, value } = await reader.read();
    if (done) throw new Error("plugin host exited before it was ready");
    text += decoder.decode(value);
  }
  reader.releaseLock();
  pluginHost = proc;
  return port;
};

export const stopPluginHost: BrowserCommand<[], void> = async () => {
  if (pluginHost === undefined) return;
  pluginHost.kill();
  await pluginHost.exited;
  pluginHost = undefined;
};

/** Starts a background hc terminal running `command`, and resolves with its address. */
export const startTerminal: BrowserCommand<[command: string], string> = async (
  _context,
  command,
) => {
  const proc = Bun.spawn(["hc", "run", "--bg", `sh -c '${command.replaceAll("'", "'\\''")}'`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = (await new Response(proc.stdout).text()).trim();
  if ((await proc.exited) !== 0) throw new Error(`hc run failed: ${out}`);
  const listed = JSON.parse(
    await new Response(Bun.spawn(["hc", "ls", "--json"], { stdout: "pipe" }).stdout).text(),
  ) as { terminals: Array<{ address: string; state: string }> };
  const live = listed.terminals.filter((terminal) => terminal.state === "live");
  const address = live.at(-1)?.address;
  if (address === undefined) throw new Error(`no live terminal after hc run: ${out}`);
  return address;
};

/** Ends a terminal that `startTerminal` started. */
export const stopTerminal: BrowserCommand<[address: string], void> = async (_context, address) => {
  const proc = Bun.spawn(["hc", "kill", address], { stdout: "ignore", stderr: "inherit" });
  await proc.exited;
};
