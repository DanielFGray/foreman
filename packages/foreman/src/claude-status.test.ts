import { afterEach, describe, expect, test } from "@effect/vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { latestClaudeStatus, recordClaudeStatus, statusDirectoryFor } from "./claude-status.ts";
import { runStatusLine } from "./claude-statusline.ts";

const roots: Array<string> = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe("Claude status line usage", () => {
  test("the newest changed session wins, and expired windows are dropped", async () => {
    const root = mkdtempSync(join(tmpdir(), "foreman-claude-status-"));
    roots.push(root);
    const rateLimits = (used: number, reset: number) => ({
      session_id: "session",
      rate_limits: {
        five_hour: { used_percentage: used, resets_at: reset },
        seven_day: { used_percentage: 20, resets_at: reset + 5000 },
      },
    });
    await run(recordClaudeStatus(root, "anthropic subscription", rateLimits(15, 110), 100_000));
    await run(recordClaudeStatus(root, "anthropic subscription", rateLimits(15, 110), 101_000));
    expect(
      await run(latestClaudeStatus(root, "anthropic subscription", 5 * 60_000, 105_000)),
    ).toEqual({
      account: "anthropic subscription",
      sessionId: "session",
      changedAt: 100_000,
      fiveHour: { usedPercent: 15, resetsAt: 110 },
      sevenDay: { usedPercent: 20, resetsAt: 5110 },
    });
    await run(recordClaudeStatus(root, "anthropic subscription", rateLimits(18, 110), 106_000));
    expect(
      await run(latestClaudeStatus(root, "anthropic subscription", 5 * 60_000, 111_000)),
    ).toEqual({
      account: "anthropic subscription",
      sessionId: "session",
      changedAt: 106_000,
      fiveHour: undefined,
      sevenDay: { usedPercent: 20, resetsAt: 5110 },
    });
  });

  test("records the figures and forwards identical stdin to the user's display", async () => {
    const root = mkdtempSync(join(tmpdir(), "foreman-claude-status-line-"));
    roots.push(root);
    const home = join(root, "home");
    const config = join(root, "config");
    const state = join(root, "state", "state.json");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(home, { recursive: true });
    mkdirSync(config, { recursive: true });
    const reset = Math.ceil(Date.now() / 1000) + 3600;
    writeFileSync(
      join(config, "settings.json"),
      JSON.stringify({ statusLine: { command: "cat" } }),
    );
    const input = JSON.stringify({
      session_id: "s1",
      rate_limits: { five_hour: { used_percentage: 9, resets_at: reset } },
    });
    expect(
      await Effect.runPromise(
        runStatusLine(input, "anthropic subscription", {
          statusDirectory: statusDirectoryFor(state),
          settings: join(config, "settings.json"),
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    ).toBe(input);
    expect(
      await run(latestClaudeStatus(join(root, "state", "claude-status"), "anthropic subscription")),
    ).toMatchObject({
      fiveHour: { usedPercent: 9, resetsAt: reset },
    });
  });
});

const run = <A, E>(effect: Effect.Effect<A, E, import("effect").FileSystem.FileSystem>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
