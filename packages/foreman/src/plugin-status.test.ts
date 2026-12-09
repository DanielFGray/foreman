import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { statusLine } from "./plugins-command.ts";
import { fetchPluginStatus } from "./plugin-status.ts";

describe("foreman plugins status", () => {
  test("a port nothing listens on is a refusal, not a hang", async () => {
    // Far from the plugin host's own port (7342): a live host may be listening there.
    const refusal = await Effect.runPromise(
      fetchPluginStatus(17445, "3 seconds").pipe(Effect.flip),
    );
    expect(refusal._tag).toBe("Refused");
    expect(refusal.message).toContain("127.0.0.1:17445");
  });

  test("a line names the running generation, and says when an edit was not applied", () => {
    expect(
      statusLine({
        id: "hello",
        generation: 2,
        phase: "active",
        error: null,
        loadError: "Unexpected ;",
      }),
    ).toBe("hello                 gen 2    active     edit not applied: Unexpected ;");
    expect(
      statusLine({
        id: "typo",
        generation: null,
        phase: "failed",
        error: null,
        loadError: "no export",
      }),
    ).toContain("-");
  });
});
