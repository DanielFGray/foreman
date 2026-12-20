import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import {
  antigravityLoginFrom,
  claudeLoginFrom,
  codexLoginFrom,
  cursorLoginFrom,
  keepAnswered,
  NO_LOGINS,
  opencodeConnectionsFrom,
  routeOf,
  spendsAccount,
  spendsName,
  spendsOf,
  unread,
  type LoginReading,
} from "./account.ts";
import { rungsOn, type Rung } from "./ladder.ts";
import { usageSourceOf, walledSeats } from "./quota.ts";
import { readLadder, readModels, Registry } from "./registry.ts";
import { registryOf } from "./scratch-store.ts";

// Each command's output as the program prints it, with every identity a
// placeholder: no real address, organisation, id, key or path.

const CLAUDE_SUBSCRIPTION = JSON.stringify({
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: "operator@example.com",
  orgId: "00000000-0000-0000-0000-000000000000",
  orgName: "Example Org",
  subscriptionType: "max",
});
const CLAUDE_KEY = JSON.stringify({
  loggedIn: true,
  authMethod: "api_key",
  apiProvider: "firstParty",
  apiKeySource: "ANTHROPIC_API_KEY",
});
const CLAUDE_SIGNED_OUT = JSON.stringify({
  loggedIn: false,
  authMethod: "none",
  apiProvider: "firstParty",
});
const CLAUDE_BEDROCK = JSON.stringify({
  loggedIn: true,
  authMethod: "third_party",
  apiProvider: "bedrock",
});

const CODEX_SUBSCRIPTION = "Logged in using ChatGPT\n";
const CODEX_KEY =
  "API key configured - sk-exam***00000\nAuthentication is checked when you send a request.\n";
const CODEX_SIGNED_OUT =
  "WARNING: proceeding, even though we could not update PATH\nNot logged in\n";

const CURSOR_SIGNED_IN = JSON.stringify({
  status: "authenticated",
  isAuthenticated: true,
  hasAccessToken: true,
  hasRefreshToken: true,
  message: "Logged in",
});
const CURSOR_SIGNED_OUT = JSON.stringify({ status: "unauthenticated", isAuthenticated: false });

const connection = (method: string) => ({
  type: "credential",
  id: "cred_placeholder",
  label: "default",
  method,
});
const OPENCODE_AUTH_LIST = JSON.stringify([
  { id: "opencode-go", name: "OpenCode Go", connections: [connection("key")] },
  { id: "claude-agent", name: "Claude Agent", connections: [connection("external")] },
  { id: "github-copilot", name: "GitHub Copilot", connections: [connection("oauth")] },
  { id: "huggingface", name: "Hugging Face", connections: [connection("key")] },
  { id: "openai", name: "OpenAI", connections: [connection("oauth")] },
  { id: "opencode", name: "OpenCode Zen", connections: [connection("oauth")] },
  { id: "openrouter", name: "OpenRouter", connections: [connection("key")] },
  { id: "zai-coding-plan", name: "Z.AI Coding Plan", connections: [connection("key")] },
]);

/** The reading a machine with these programs' answers gives. */
const readingOf = (answers: {
  readonly claude?: string;
  readonly codex?: string;
  readonly cursor?: string;
  readonly opencode?: string;
}): LoginReading => ({
  sole: new Map([
    ...(answers.claude === undefined ? [] : [["claude", claudeLoginFrom(answers.claude)] as const]),
    ...(answers.codex === undefined ? [] : [["codex", codexLoginFrom(answers.codex)] as const]),
    ...(answers.cursor === undefined ? [] : [["cursor", cursorLoginFrom(answers.cursor)] as const]),
  ]),
  opencode: Option.fromNullishOr(answers.opencode).pipe(Option.map(opencodeConnectionsFrom)),
});

const MACHINE = readingOf({
  claude: CLAUDE_SUBSCRIPTION,
  codex: CODEX_SUBSCRIPTION,
  cursor: CURSOR_SIGNED_IN,
  opencode: OPENCODE_AUTH_LIST,
});

const nameOf = (harness: string, model: string | undefined, reading = MACHINE) =>
  spendsName(spendsOf(routeOf({ harness, model }), reading));

const rung = (name: string, harness: string, model: string): Rung => ({
  name,
  harness,
  level: 1,
  model,
  spends: unread("unread", "a placeholder the registry replaces", false),
  enabled: true,
  author: true,
  unmetered: false,
});

describe("an opencode claude-agent seat", () => {
  test("spends the anthropic subscription the claude program is signed in to", () => {
    expect(nameOf("opencode", "claude-agent/opus")).toBe("anthropic subscription");
  });

  test("is read through the claude probe, so the claude allowance gates it", () => {
    expect(
      usageSourceOf(
        spendsOf(routeOf({ harness: "opencode", model: "claude-agent/opus" }), MACHINE),
      ),
    ).toEqual({
      _tag: "Probe",
      probe: "claude",
    });
  });

  it.live(
    "decoded from a model row, reads back as the anthropic subscription and is walled with it",
    () =>
      Effect.gen(function* () {
        const ladder = yield* readLadder.pipe(
          Effect.provide(
            registryOf([rung("opus-agent", "opencode", "claude-agent/opus")], [], MACHINE),
          ),
          Effect.scoped,
        );
        expect(ladder.map((one) => [one.name, spendsName(one.spends)])).toEqual([
          ["opus-agent", "anthropic subscription"],
        ]);
        const spent = {
          account: "anthropic subscription",
          plan: undefined,
          allowances: [{ window: "five_hour", usedPercent: 100, resetsAt: new Date(8.64e15) }],
          rungs: rungsOn(ladder, "anthropic subscription"),
          reviewers: [],
        };
        expect([...walledSeats([spent]).author]).toEqual(["opus-agent"]);
      }),
  );
});

describe("routeOf and spendsOf", () => {
  test.each([
    ["claude", undefined, "anthropic subscription"],
    ["claude", "opus", "anthropic subscription"],
    ["codex", "gpt-placeholder", "openai subscription"],
    ["cursor", "auto", "cursor subscription"],
    ["opencode", "opencode-go/model-placeholder", "opencode go"],
    ["opencode", "opencode/model-placeholder", "opencode zen"],
    ["opencode", "openai/model-placeholder", "openai subscription"],
    ["opencode", "github-copilot/model-placeholder", "github-copilot subscription"],
    ["opencode", "openrouter/vendor/model-placeholder", "openrouter key"],
    ["opencode", "zai-coding-plan/model-placeholder", "zai coding-plan"],
    ["opencode", "huggingface/model-placeholder", "huggingface key"],
  ])("a %s seat on %s spends %s", (harness, model, account) => {
    expect(nameOf(harness, model)).toBe(account);
  });

  test("a seat whose login holds no named kind is unread, keyed by its holder", () => {
    expect(spendsOf(routeOf({ harness: "opencode", model: "mystery/model" }), MACHINE)).toEqual(
      unread("opencode mystery login", "opencode holds no connection for mystery", true),
    );
    expect(spendsOf(routeOf({ harness: "opencode", model: "bare" }), MACHINE)._tag).toBe("Unread");
    expect(spendsOf(routeOf({ harness: "pi", model: "openai-codex/model" }), MACHINE)).toEqual(
      unread("pi openai-codex login", "pi has no login status command foreman reads", true),
    );
  });

  test("two seats behind one unread login share one key, and other unread logins do not", () => {
    const signedOut = readingOf({ claude: CLAUDE_SIGNED_OUT });
    expect(nameOf("claude", "opus", signedOut)).toBe(
      nameOf("opencode", "claude-agent/x", signedOut),
    );
    expect(nameOf("opencode", "mystery/a")).not.toBe(nameOf("opencode", "other/b"));
  });

  test("a program the tick did not read is unread and transient", () => {
    expect(spendsOf(routeOf({ harness: "claude", model: "opus" }), NO_LOGINS)).toEqual(
      unread("claude login", "the login was not read this tick", false),
    );
  });
});

describe("keepAnswered", () => {
  const timedOut = (holder: string) => unread(holder, "gave no answer in 30s", false);
  const slow: LoginReading = {
    sole: new Map([
      ["claude", timedOut("claude login")],
      ["codex", timedOut("codex login")],
    ]),
    opencode: Option.some(Result.fail(timedOut("opencode login"))),
  };

  // The account's name keys its break and its walls: a slow status command
  // that renamed the account to its holder for one tick would drop its break.
  test("a status command that times out keeps the account the program last answered", () => {
    const reading = keepAnswered(MACHINE, slow);
    expect(nameOf("codex", "gpt-placeholder", reading)).toBe("openai subscription");
    expect(nameOf("claude", "opus", reading)).toBe("anthropic subscription");
    expect(nameOf("opencode", "opencode-go/model-placeholder", reading)).toBe("opencode go");
  });

  test("a login the operator must fix is never answered by an older one", () => {
    const signedOut = readingOf({ claude: CLAUDE_SIGNED_OUT });
    expect(
      spendsOf(routeOf({ harness: "claude", model: undefined }), keepAnswered(MACHINE, signedOut)),
    ).toEqual(claudeLoginFrom(CLAUDE_SIGNED_OUT));
  });

  test("a program never answered stays unread and transient", () => {
    expect(nameOf("codex", "gpt-placeholder", keepAnswered(NO_LOGINS, slow))).toBe("codex login");
  });
});

describe("the status decoders", () => {
  test.each([
    [
      "a claude.ai login",
      CLAUDE_SUBSCRIPTION,
      spendsAccount({ vendor: "anthropic", login: "subscription" }),
    ],
    ["a key", CLAUDE_KEY, spendsAccount({ vendor: "anthropic", login: "key" })],
  ])("claude auth status: %s", (_, output, spends) => {
    expect(claudeLoginFrom(output)).toEqual(spends);
  });

  test("claude signed out, or billing a cloud provider, is unread for good", () => {
    expect(claudeLoginFrom(CLAUDE_SIGNED_OUT)).toMatchObject({ _tag: "Unread", permanent: true });
    expect(claudeLoginFrom(CLAUDE_BEDROCK)).toMatchObject({ _tag: "Unread", permanent: true });
  });

  test("an answer foreman cannot read is unread for now, and says nothing of the output", () => {
    const garbled = claudeLoginFrom("operator@example.com is not JSON");
    expect(garbled).toMatchObject({ _tag: "Unread", permanent: false });
    expect(JSON.stringify(garbled)).not.toContain("example.com");
  });

  test("codex login status names the kind and never echoes the key", () => {
    expect(codexLoginFrom(CODEX_SUBSCRIPTION)).toEqual(
      spendsAccount({ vendor: "openai", login: "subscription" }),
    );
    expect(codexLoginFrom(CODEX_KEY)).toEqual(spendsAccount({ vendor: "openai", login: "key" }));
    expect(codexLoginFrom(CODEX_SIGNED_OUT)).toMatchObject({ _tag: "Unread", permanent: true });
    expect(
      JSON.stringify(codexLoginFrom(`Logged in using ${"sk-exam"}something new`)),
    ).not.toContain("sk-");
  });

  test("cursor-agent status: a signed-in session is the subscription", () => {
    expect(cursorLoginFrom(CURSOR_SIGNED_IN)).toEqual(
      spendsAccount({ vendor: "cursor", login: "subscription" }),
    );
    expect(cursorLoginFrom(CURSOR_SIGNED_OUT)).toMatchObject({ _tag: "Unread", permanent: true });
  });

  test("agy login --status: exit code decides signed in vs signed out, and models route per quota group", () => {
    const signedIn: LoginReading = {
      sole: new Map([["antigravity", antigravityLoginFrom(0)]]),
      opencode: Option.none(),
    };
    expect(
      spendsOf(routeOf({ harness: "antigravity", model: "gemini-4-neon-high" }), signedIn),
    ).toEqual(spendsAccount({ vendor: "google", login: "gemini" }));
    expect(
      spendsOf(routeOf({ harness: "antigravity", model: "claude-sonnet-5-5-medium" }), signedIn),
    ).toEqual(spendsAccount({ vendor: "google", login: "claude-gpt" }));
    expect(antigravityLoginFrom(1)).toMatchObject({ _tag: "Unread", permanent: true });
    expect(antigravityLoginFrom(2)).toMatchObject({ _tag: "Unread", permanent: false });
  });

  test("opencode auth list: each provider id with the method of its first connection", () => {
    const connections = opencodeConnectionsFrom(OPENCODE_AUTH_LIST);
    expect(Result.map(connections, (map) => map.get("claude-agent"))).toEqual(
      Result.succeed("external"),
    );
    expect(Result.isFailure(opencodeConnectionsFrom("{}"))).toBe(true);
  });
});

describe("usageSourceOf", () => {
  test.each([
    ["anthropic", "subscription", { _tag: "Probe", probe: "claude" }],
    ["openai", "subscription", { _tag: "Probe", probe: "codex" }],
    ["opencode", "go", { _tag: "Probe", probe: "go" }],
    ["cursor", "subscription", { _tag: "Probe", probe: "cursor" }],
    ["google", "gemini", { _tag: "Probe", probe: "antigravity-gemini" }],
    ["google", "claude-gpt", { _tag: "Probe", probe: "antigravity-claude-gpt" }],
  ] as const)("%s %s is read by its probe", (vendor, login, source) => {
    expect(usageSourceOf(spendsAccount({ vendor, login } as never))).toEqual(source);
  });

  test.each([
    spendsAccount({ vendor: "anthropic", login: "key" }),
    spendsAccount({ vendor: "openai", login: "key" }),
    spendsAccount({ vendor: "opencode", login: "zen" }),
    spendsAccount({ vendor: "github-copilot", login: "subscription" }),
    spendsAccount({ vendor: "openrouter", login: "key" }),
  ])("%o is unreadable for good, so never gated", (spends) => {
    expect(usageSourceOf(spends)).toMatchObject({ _tag: "None", permanent: true });
  });

  test("an unread login carries its own reason and permanence", () => {
    expect(usageSourceOf(unread("codex login", "codex gave no answer in 30s", false))).toEqual({
      _tag: "None",
      detail: "codex gave no answer in 30s",
      permanent: false,
    });
  });
});

describe("the registry's models", () => {
  it.live("name the account a seat on each would spend", () =>
    Effect.gen(function* () {
      const models = yield* Effect.flatMap(Registry, () => readModels).pipe(
        Effect.provide(
          registryOf(
            [
              rung("agent", "opencode", "claude-agent/opus"),
              rung("go", "opencode", "opencode-go/glm"),
            ],
            [],
            MACHINE,
          ),
        ),
        Effect.scoped,
      );
      expect(models.map((one) => [one.model, one.account.name, one.account.login])).toEqual([
        ["claude-agent/opus", "anthropic subscription", "subscription"],
        ["opencode-go/glm", "opencode go", "go"],
      ]);
    }),
  );
});
