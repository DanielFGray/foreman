/**
 * The fixture UI server in its own process. Stopping the process closes the
 * page's WebSocket, as `foreman serve` exiting does. An in-process stop would
 * wait for the open socket: Bun's graceful stop does not end it.
 */
import { fixtureReading, startFixtureServer } from "../../src/fixtures.ts";

const [portArg, origin, terminal] = process.argv.slice(2);
if (portArg === undefined || origin === undefined) {
  throw new Error("usage: ui-server-process.ts <port> <trusted-origin> [hc-terminal]");
}

const reading = fixtureReading();
const server = await startFixtureServer({
  port: Number(portArg),
  page: true,
  trustedOrigins: [origin],
  reading:
    terminal === undefined
      ? undefined
      : {
          ...reading,
          placements: [
            {
              key: "ts-live",
              label: "Live agent",
              project: "amux",
              parent: null,
              node: "author",
              stands: "author",
              via: null,
              state: "running",
              gates: [],
              column: "authoring",
              stage: "author",
              handedBy: null,
              step: null,
              url: null,
              pr: null,
              terminal,
              startedAt: null,
              runs: [],
            },
          ],
        },
});
// SIGTERM must end the process through `exit`, so the fixture folder is removed.
process.on("SIGTERM", () => process.exit(0));
process.on("exit", server.cleanup);
console.log(`ui-server ready ${server.port} ${server.folder}`);
await new Promise(() => {});
