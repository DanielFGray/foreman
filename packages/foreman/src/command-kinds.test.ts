import { afterAll, describe, expect, layer, test } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Schema as S } from "effect";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_COMMAND, CommandKind, CommandKindsFile, kindsOf } from "./command-kinds.ts";
import { readCommandKinds, updateCommandKinds } from "./command-kinds-file.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-kinds-test-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const notify = {
  command: ["/config/notify-landed.sh"],
  boundary: "outside",
  ground: "none",
  idempotent: true,
  exits: [{ id: "sent", name: "sent" }],
  params: [],
  requirements: [
    { kind: "env", name: "SLACK_BOT_TOKEN" },
    { kind: "bin", name: "curl" },
  ],
  compensate: ["/config/notify-landed-undo.sh"],
  timeoutMinutes: 2,
} as const;

describe("a command entry", () => {
  test("defaults its flags, empty lists and timeout", () => {
    const entry = S.decodeSync(CommandKind)({
      boundary: "inside",
      ground: "worktree",
      exits: [{ id: "ok", name: "ok" }],
    });
    expect(entry).toEqual({
      boundary: "inside",
      ground: "worktree",
      exitFromStatus: false,
      compareBase: false,
      exits: [{ id: "ok", name: "ok" }],
      params: [],
      requirements: [],
      timeoutMinutes: 10,
    });
  });

  test("keeps an omitted command, so the block's command parameter is the argv", () => {
    const entry = S.decodeSync(CommandKind)({
      boundary: "inside",
      ground: "proving",
      exits: [{ id: "passed", name: "passed" }],
    });
    expect(entry.command).toBeUndefined();
  });

  test("refuses a boundary or ground it does not name", () => {
    expect(() =>
      S.decodeUnknownSync(CommandKind)({
        boundary: "sideways",
        ground: "worktree",
        exits: [],
      }),
    ).toThrow();
    expect(() =>
      S.decodeUnknownSync(CommandKind)({
        boundary: "inside",
        ground: "elsewhere",
        exits: [],
      }),
    ).toThrow();
  });
});

layer(BunServices.layer, { excludeTestServices: true })("the commands file", (it) => {
  it.effect("a missing file holds only the built-in check", () =>
    Effect.gen(function* () {
      const read = yield* readCommandKinds(join(folder, "missing.json"));
      expect(read).toEqual({
        value: { commands: { check: CHECK_COMMAND } },
        error: undefined,
        text: undefined,
      });
      expect(kindsOf(read.value).check).toEqual(CHECK_COMMAND);
    }),
  );

  it.effect("an entry round-trips through the schema and the file", () =>
    Effect.gen(function* () {
      const path = join(folder, "round-trip.json");
      writeFileSync(path, JSON.stringify({ commands: { "notify-landed": notify } }, null, 2));
      const first = yield* readCommandKinds(path);
      expect(first.error).toBeUndefined();
      expect(first.value.commands["notify-landed"]!).toEqual({
        ...notify,
        exitFromStatus: false,
        compareBase: false,
      });

      yield* updateCommandKinds(path, (file) => ({
        ...file,
        commands: {
          ...file.commands,
          "notify-landed": { ...file.commands["notify-landed"]!, timeoutMinutes: 3 },
        },
      }));
      const again = yield* readCommandKinds(path);
      expect(again.value.commands["notify-landed"]?.timeoutMinutes).toBe(3);
      expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    }),
  );

  it.effect("an update writes the file as stored, adding no built-in check", () =>
    Effect.gen(function* () {
      const path = join(folder, "stored.json");
      writeFileSync(path, JSON.stringify({ commands: { n: notify } }));
      yield* updateCommandKinds(path, (file) => ({
        ...file,
        commands: { ...file.commands, n: { ...file.commands["n"]!, timeoutMinutes: 4 } },
      }));
      const written = JSON.parse(readFileSync(path, "utf8"));
      expect(Object.keys(written.commands)).toEqual(["n"]);
      expect(written.commands.check).toBeUndefined();
      expect(written.commands.n.timeoutMinutes).toBe(4);

      const read = yield* readCommandKinds(path);
      expect(read.value.commands.check).toEqual(CHECK_COMMAND);
      expect(read.value.commands["n"]?.timeoutMinutes).toBe(4);
    }),
  );

  it.effect("a file that does not decode says why, and an update refuses it", () =>
    Effect.gen(function* () {
      const path = join(folder, "broken.json");
      writeFileSync(path, JSON.stringify({ commands: { bad: { boundary: "sideways" } } }));
      const read = yield* readCommandKinds(path);
      expect(read.value).toEqual({ commands: { check: CHECK_COMMAND } });
      expect(read.error).toContain("does not decode");

      const refused = yield* Effect.flip(updateCommandKinds(path, (file) => file));
      expect(refused._tag).toBe("RewriteError");
      expect(readFileSync(path, "utf8")).toContain("sideways");
    }),
  );

  test("an operator's check entry replaces the built-in one", () => {
    const file = S.decodeSync(CommandKindsFile)({
      commands: {
        check: {
          boundary: "inside",
          ground: "proving",
          exits: [{ id: "green", name: "green" }],
        },
      },
    });
    expect(kindsOf(file).check!.exits).toEqual([{ id: "green", name: "green" }]);
  });
});
