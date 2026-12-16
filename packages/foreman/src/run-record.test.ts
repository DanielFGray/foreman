import { describe, expect, test } from "@effect/vitest";
import type { Item } from "./records.ts";
import { newRunFor, poolFor } from "./run-record.ts";
import { spendsAccount, unread } from "./account.ts";

const task = (overrides: Partial<Item> = {}) =>
  ({
    id: "ts-1",
    title: "Measure the stack-safety candidates",
    project: "quill",
    labels: [],
    status: "in_progress",
    ...overrides,
  }) as unknown as Item;

const run = (overrides: Partial<Parameters<typeof newRunFor>[0]> = {}) => ({
  task: task(),
  branch: "foreman/ts-1",
  harness: "opencode",
  model: "opencode-go/deepseek-v4-flash",
  rung: "cheap",
  spends: spendsAccount({ vendor: "opencode", login: "go" }),
  role: "author" as const,
  node: "author",
  ...overrides,
});

describe("poolFor", () => {
  test("names an account as the trials table spells it", () => {
    expect(poolFor(spendsAccount({ vendor: "openai", login: "subscription" }), "codex")).toBe(
      "OpenAI",
    );
    expect(poolFor(spendsAccount({ vendor: "opencode", login: "go" }), "opencode")).toBe(
      "OpenCode Go",
    );
    expect(poolFor(spendsAccount({ vendor: "opencode", login: "zen" }), "opencode")).toBe(
      "OpenCode Zen",
    );
    expect(poolFor(spendsAccount({ vendor: "anthropic", login: "subscription" }), "claude")).toBe(
      "Anthropic",
    );
  });

  test("writes an account it has no name for as itself", () => {
    // A wrong pool name is worse than a key nobody recognises: it silently
    // splits one account's history into two.
    expect(
      poolFor(spendsAccount({ vendor: "other", provider: "brand-new", login: "key" }), "opencode"),
    ).toBe("brand-new key");
  });
});

describe("newRunFor", () => {
  test("states the run foreman knows at dispatch and nothing it did not", () => {
    expect(newRunFor(run())).toEqual({
      project: "quill",
      task: "ts-1",
      slice: "Measure the stack-safety candidates",
      kind: "opencode",
      pool: "OpenCode Go",
      model: "opencode-go/deepseek-v4-flash",
      rung: "cheap",
      node: "author",
      work: "build",
      commit: undefined,
      size: undefined,
      evidence: "foreman/ts-1",
    });
  });

  test("reads size from the task's label", () => {
    expect(newRunFor(run({ task: task({ labels: ["size:2"] }) }))).toMatchObject({ size: 2 });
  });

  test("a review run is review work and records the tip it reads", () => {
    expect(newRunFor(run({ role: "review", node: "review", commit: "c1" }))).toMatchObject({
      work: "review",
      node: "review",
      commit: "c1",
    });
  });

  test("a research task's author does research", () => {
    expect(newRunFor(run({ task: task({ labels: ["research"] }) }))).toMatchObject({
      work: "research",
    });
  });

  test("names the harness when the account cannot be read", () => {
    // A seat whose login was unread still ran; the harness is the honest pool
    // rather than an account foreman invented.
    expect(
      newRunFor(
        run({
          spends: unread("opencode login", "no model names a provider", true),
          model: undefined,
        }),
      ),
    ).toMatchObject({
      pool: "opencode",
      model: "opencode",
    });
  });
});
