import { describe, expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import { statusLine } from "./plugins-command.ts";
import { fetchPluginStatus } from "./plugin-status.ts";
import { HANG_GUARD } from "./test-wait.ts";

describe("foreman plugins status", () => {
  it.live("a port nothing listens on is a refusal, not a hang", () =>
    Effect.gen(function* () {
      // Far from the plugin host's own port (7342): a live host may be listening there.
      const refusal = yield* fetchPluginStatus(17445, HANG_GUARD).pipe(Effect.flip);
      expect(refusal._tag).toBe("Refused");
      expect(refusal.message).toContain("127.0.0.1:17445");
    }),
  );

  test("a line names the running generation, and says when an edit was not applied", () => {
    expect(
      statusLine({
        id: "hello",
        generation: 2,
        phase: "active",
        error: null,
        loadError: "Unexpected ;",
        waitingFor: [],
      }),
    ).toBe("hello                 gen 2    active     edit not applied: Unexpected ;");
    expect(
      statusLine({
        id: "typo",
        generation: null,
        phase: "failed",
        error: null,
        loadError: "no export",
        waitingFor: [],
      }),
    ).toContain("-");
  });

  test("a waiting line names each missing service and who would provide it", () => {
    expect(
      statusLine({
        id: "task-detail",
        generation: 0,
        phase: "waiting",
        error: null,
        loadError: null,
        waitingFor: [
          { service: "foreman/Tracker", provider: null },
          { service: "foreman/Factory", provider: "foreman-client" },
        ],
      }),
    ).toBe(
      "task-detail           gen 0    waiting    waiting for foreman/Tracker (no loaded plugin provides it), foreman/Factory (from foreman-client)",
    );
  });
});
