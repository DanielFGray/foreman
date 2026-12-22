import { Database } from "bun:sqlite";
import { describe, expect, it, test } from "@effect/vitest";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import {
  type CredentialRow,
  credentialsFrom,
  readOpencodeCredentials,
} from "./opencode-credentials.ts";

const NOW = Date.parse("2026-11-25T12:00:00Z");
const api = (key: string) => JSON.stringify({ type: "api", key });
const oauth = (access: string, expires: number) =>
  JSON.stringify({ type: "oauth", methodID: "device", refresh: "r", access, expires });
const row = (
  integration: string,
  value: string,
  active: number | null = null,
  updated = 1,
): CredentialRow => ({
  integration,
  value,
  active,
  updated,
});

describe("credentialsFrom", () => {
  test("the active credential of an integration wins over a newer unmarked one", () => {
    const chosen = credentialsFrom([
      row("opencode-go", api("in-use"), 1, 1),
      row("opencode-go", api("newer"), null, 2),
    ]);
    expect(chosen.get("opencode-go")).toEqual({ type: "api", key: "in-use" });
  });

  test("among unmarked rows the newest wins, and a value of neither shape is skipped", () => {
    const chosen = credentialsFrom([
      row("openrouter", api("old"), null, 1),
      row("openrouter", api("new"), null, 2),
      row("huggingface", JSON.stringify({ type: "wellknown" })),
    ]);
    expect(chosen.get("openrouter")).toEqual({ type: "api", key: "new" });
    expect(chosen.has("huggingface")).toBe(false);
  });
});

describe("readOpencodeCredentials", () => {
  it.live("reads the credential table of opencode's database without writing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-credentials-" });
      const file = join(directory, "opencode.db");
      const db = new Database(file);
      db.run(
        "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL, connector_id text, method_id text, active integer, time_created integer NOT NULL, time_updated integer NOT NULL)",
      );
      db.run(
        "INSERT INTO credential VALUES ('c1', 'opencode-go', 'OpenCode Go', ?, NULL, NULL, 1, 1, 1)",
        [api("go-key")],
      );
      db.close();
      const read = yield* readOpencodeCredentials(file);
      expect([...read]).toEqual([["opencode-go", { type: "api", key: "go-key" }]]);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("a database that is not there is an error naming it", () =>
    Effect.gen(function* () {
      const result = yield* Effect.flip(readOpencodeCredentials("/nonexistent/opencode.db"));
      expect(result.database).toBe("/nonexistent/opencode.db");
    }),
  );
});
