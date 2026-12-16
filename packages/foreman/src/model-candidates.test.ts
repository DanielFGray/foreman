import { describe, expect, test } from "@effect/vitest";
import type { Catalog } from "./model-advice-catalog.ts";
import { candidatesFrom } from "./model-candidates.ts";

const catalog: Catalog = {
  anthropic: {
    name: "Anthropic",
    models: {
      "claude-a": { name: "Claude A", tool_call: true },
      "claude-old": { name: "Old", tool_call: true, status: "deprecated" },
      "claude-chat": { name: "Chat only", tool_call: false },
    },
  },
  "opencode-go": { name: "OpenCode Go", models: { "kimi-k3": { name: "Kimi", tool_call: true } } },
  google: { name: "Google", models: { gemini: { name: "Gemini", tool_call: true } } },
};

describe("candidatesFrom", () => {
  test("claude takes the bare id, opencode the provider-qualified one", () => {
    const found = candidatesFrom(catalog, [
      { harness: "claude", catalogProvider: "anthropic" },
      { harness: "opencode", catalogProvider: "opencode-go" },
    ]);
    expect(found.map((one) => [one.harness, one.model, one.pool])).toEqual([
      ["claude", "claude-a", "Anthropic"],
      ["opencode", "opencode-go/kimi-k3", "OpenCode Go"],
    ]);
  });

  test("a provider with no login offers nothing", () => {
    expect(candidatesFrom(catalog, [])).toEqual([]);
  });
});
