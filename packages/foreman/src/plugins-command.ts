import { Command, Flag } from "effect/cli";
import { Console, Effect, FileSystem } from "effect";
import { DEFAULT_PLUGIN_PORT, fetchPluginStatus, type PluginStatus } from "./plugin-status.ts";

/**
 * `foreman plugins`: what an agent that writes a plugin needs
 * (`docs/design/plugins.md`, "Live authoring"). `status` asks the running plugin
 * host over its own socket, so the answer is what the canvas shows now.
 * `--skill` prints `src/plugins-skill.md`, read at runtime like `foreman --skill`.
 */

const port = Flag.Int("port").pipe(
  Flag.withDefault(DEFAULT_PLUGIN_PORT),
  Flag.withDescription("Port of the plugin host's WebSocket, on 127.0.0.1"),
);

const json = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Print one JSON array of plugins"),
);

const skill = Flag.Boolean("skill").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Print how to write a plugin, then exit"),
);

/** One plugin per line: id, generation, phase, then the error or the wait that matters. */
export const statusLine = (row: PluginStatus) =>
  [
    row.id.padEnd(20),
    (row.generation === null ? "-" : `gen ${row.generation}`).padEnd(7),
    row.phase.padEnd(9),
    row.error !== null ? `failed: ${row.error}` : "",
    row.loadError !== null ? `edit not applied: ${row.loadError}` : "",
    row.waitingFor.length > 0
      ? `waiting for ${row.waitingFor
          .map(({ service, provider }) =>
            provider === null
              ? `${service} (no loaded plugin provides it)`
              : `${service} (from ${provider})`,
          )
          .join(", ")}`
      : "",
  ]
    .filter((part) => part.trim() !== "")
    .join("  ");

const status = Command.make("status", { port, json }, ({ port, json }) =>
  fetchPluginStatus(port).pipe(
    Effect.flatMap((rows) =>
      json
        ? Console.log(JSON.stringify(rows, null, 2))
        : Console.log(rows.length === 0 ? "no plugins loaded" : rows.map(statusLine).join("\n")),
    ),
  ),
).pipe(Command.withDescription("List each plugin's generation, state and load error"));

const printSkill = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.readFileString(`${import.meta.dirname}/plugins-skill.md`)),
  Effect.flatMap(Console.log),
);

export const pluginsCommand = Command.make("plugins", { skill }, ({ skill }) =>
  skill
    ? printSkill
    : Console.log("usage: foreman plugins status [--json] | foreman plugins --skill"),
).pipe(
  Command.withDescription(
    "Author plugins for foreman's front ends: status of the plugin host, and the skill",
  ),
  Command.withSubcommands([status]),
);
