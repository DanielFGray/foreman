import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { configDirectory } from "./paths.ts";

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      "alerts.notifications": Schema.optionalKey(Schema.Boolean),
      "alerts.sounds": Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

/** Read at delivery time. A partial edit must never turn muted alerts back on. */
export const readAlerts = (directory = configDirectory()) => {
  try {
    const options = decode(readFileSync(join(directory, "options.json"), "utf8"));
    return {
      notifications: options["alerts.notifications"] ?? true,
      sounds: options["alerts.sounds"] ?? true,
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { notifications: true, sounds: true };
    }
    console.warn(
      "Cannot read foreman alert options. Alerts are muted until options.json is valid.",
    );
    return { notifications: false, sounds: false };
  }
};
