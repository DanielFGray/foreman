import { Match, Option, Result, Schema as S } from "effect";

/**
 * The account a seat spends, derived from the login its harness holds.
 *
 * An account is a vendor and a kind of login, because those two decide which
 * wallet pays: a subscription has paced windows, a key bills dollars, and the
 * same vendor offers both. A seat's account is never typed: its route says
 * which program holds the login (`routeOf`), and that program's own status
 * command says what the login is (`src/logins.ts`). The pair is read every
 * tick, so a login that changes moves its seats with it.
 *
 * The design and its assumptions are in docs/design/accounts.md.
 */

/** Vendor ids opencode names with a login kind of their own; any other id is an `other` account. */
const NAMED_VENDORS = [
  "anthropic",
  "openai",
  "opencode",
  "opencode-go",
  "github-copilot",
  "openrouter",
  "zai",
  "zai-coding-plan",
  "cursor",
  "google",
] as const;

/**
 * Every account foreman can name. Each vendor lists only the logins it has, so
 * an impossible pair (an opencode key, an openrouter subscription) does not
 * decode. A provider opencode connects that has no member here keeps its own
 * id and the method it was connected by.
 */
export const Account = S.Union([
  S.Struct({ vendor: S.Literal("anthropic"), login: S.Literals(["subscription", "key"]) }),
  S.Struct({ vendor: S.Literal("openai"), login: S.Literals(["subscription", "key"]) }),
  S.Struct({ vendor: S.Literal("opencode"), login: S.Literals(["go", "zen"]) }),
  S.Struct({ vendor: S.Literal("github-copilot"), login: S.Literal("subscription") }),
  S.Struct({ vendor: S.Literal("openrouter"), login: S.Literal("key") }),
  S.Struct({ vendor: S.Literal("zai"), login: S.Literals(["coding-plan", "key"]) }),
  S.Struct({ vendor: S.Literal("cursor"), login: S.Literal("subscription") }),
  S.Struct({ vendor: S.Literal("google"), login: S.Literals(["gemini", "claude-gpt"]) }),
  S.Struct({
    vendor: S.Literal("other"),
    provider: S.String.check(
      S.makeFilter((id: string) =>
        (NAMED_VENDORS as ReadonlyArray<string>).includes(id)
          ? `${id} is a named vendor, not an other account`
          : undefined,
      ),
    ),
    login: S.Literals(["key", "oauth"]),
  }),
]);
export type Account = typeof Account.Type;

/**
 * What a seat spends: an account, or the login that could not be read and why.
 *
 * An unread login keeps its holder's name, so two seats behind one unread login
 * still share an identity for walls and for the tick's spread, and the quota
 * view names the login that needs the operator. `permanent` is true when the
 * read cannot succeed until the operator acts (signed out, no status command),
 * false when the next tick may read it (a timeout, an answer of a new shape).
 */
export const Spends = S.Union([
  S.TaggedStruct("Account", { account: Account }),
  S.TaggedStruct("Unread", { holder: S.String, reason: S.String, permanent: S.Boolean }),
]);
export type Spends = typeof Spends.Type;

export const spendsAccount = (account: Account): Spends => ({ _tag: "Account", account });

export const unread = (holder: string, reason: string, permanent: boolean): Spends => ({
  _tag: "Unread",
  holder,
  reason,
  permanent,
});

/** The account's name: the key the quota reading, the walls and the views use. */
export const spendsName = (spends: Spends): string =>
  spends._tag === "Unread" ? spends.holder : accountName(spends.account);

export const accountName = (account: Account): string =>
  account.vendor === "other"
    ? `${account.provider} ${account.login}`
    : `${account.vendor} ${account.login}`;

/**
 * A seat's account as output names it: the name the quota reading keys on,
 * the vendor and the login kind, or why the login could not be read.
 */
export const AccountView = S.Struct({
  name: S.String,
  /** The vendor, or the provider id opencode names; null when the login is unread. */
  vendor: S.NullOr(S.String),
  /** The kind of login (`subscription`, `key`, `go`, ...); null when the login is unread. */
  login: S.NullOr(S.String),
  /** Why the login could not be read; null when it was. */
  unreadable: S.NullOr(S.String),
});
export type AccountView = typeof AccountView.Type;

export const accountView = (spends: Spends): AccountView =>
  spends._tag === "Unread"
    ? { name: spends.holder, vendor: null, login: null, unreadable: spends.reason }
    : {
        name: accountName(spends.account),
        vendor: spends.account.vendor === "other" ? spends.account.provider : spends.account.vendor,
        login: spends.account.login,
        unreadable: null,
      };

/**
 * Who holds the login a seat spends.
 *
 * The claude, codex and cursor harnesses each run on their program's one
 * login. opencode holds a connection per provider id, and its model id names
 * the provider; `claude-agent` runs the operator's own `claude` program, so it
 * spends the claude login. pi keeps its logins in a file and has no status
 * command foreman has verified, so a pi seat's login is not read. A harness
 * foreman does not know has no route.
 */
/** Which Google AI Pro quota group an Antigravity model draws from. */
export type AntigravityGroup = "gemini" | "claude-gpt";

/**
 * Antigravity splits one Google login into two independent quota buckets:
 * Gemini models and third-party Claude/GPT models.
 */
export const antigravityGroupOf = (model: string | undefined): AntigravityGroup => {
  if (model === undefined) return "gemini";
  const slash = model.lastIndexOf("/");
  const bare = (slash === -1 ? model : model.slice(slash + 1)).toLowerCase();
  return bare.startsWith("claude") || bare.startsWith("gpt") ? "claude-gpt" : "gemini";
};

export type Route =
  | { readonly _tag: "Program"; readonly program: SoleLogin }
  | { readonly _tag: "Antigravity"; readonly group: AntigravityGroup }
  | { readonly _tag: "Opencode"; readonly provider: string }
  | { readonly _tag: "None"; readonly holder: string; readonly reason: string };

/** The programs that hold one login each. */
export type SoleLogin = "claude" | "codex" | "cursor" | "antigravity";

/** Every program whose status command foreman reads. */
export type Program = SoleLogin | "opencode";

export const routeOf = (seat: {
  readonly harness: string;
  readonly model: string | undefined;
}): Route => {
  const prefix = Option.fromNullishOr(seat.model).pipe(
    Option.flatMap((model) => {
      const slash = model.indexOf("/");
      return slash > 0 ? Option.some(model.slice(0, slash)) : Option.none();
    }),
  );
  return Match.value(seat.harness).pipe(
    Match.when("claude", (): Route => ({ _tag: "Program", program: "claude" })),
    Match.when("codex", (): Route => ({ _tag: "Program", program: "codex" })),
    Match.when("cursor", (): Route => ({ _tag: "Program", program: "cursor" })),
    Match.when("antigravity", (): Route => ({
      _tag: "Antigravity",
      group: antigravityGroupOf(seat.model),
    })),
    Match.when("opencode", () =>
      Option.match(prefix, {
        onNone: (): Route => ({
          _tag: "None",
          holder: "opencode login",
          reason: "the seat names no provider/model, so no opencode connection is named",
        }),
        onSome: (provider): Route =>
          provider === "claude-agent"
            ? { _tag: "Program", program: "claude" }
            : { _tag: "Opencode", provider },
      }),
    ),
    Match.when("pi", () => ({
      _tag: "None" as const,
      holder: `pi ${Option.getOrElse(prefix, () => "default")} login`,
      reason: "pi has no login status command foreman reads",
    })),
    Match.orElse((harness): Route => ({
      _tag: "None",
      holder: `${harness} login`,
      reason: `foreman reads no login for the ${harness} harness`,
    })),
  );
};

/** The program a route asks, or none when nothing is asked. */
export const programOf = (route: Route): Option.Option<Program> =>
  route._tag === "Program"
    ? Option.some(route.program)
    : route._tag === "Antigravity"
      ? Option.some("antigravity")
      : route._tag === "Opencode"
        ? Option.some("opencode")
        : Option.none();

/** opencode's connections, by provider id: the method each was connected by. */
export type Connections = ReadonlyMap<string, string>;

/**
 * One tick's reading of the programs' logins. A program the tick did not ask
 * is absent; every asked program has an answer, an unread one included.
 */
export interface LoginReading {
  readonly sole: ReadonlyMap<SoleLogin, Spends>;
  readonly opencode: Option.Option<Result.Result<Connections, Spends>>;
}

export const NO_LOGINS: LoginReading = { sole: new Map(), opencode: Option.none() };

/**
 * `fresh`, with each transient failure answered by the login `known` last
 * read for that program. A status command that is slow or answers in a new
 * shape says nothing about which login its program holds, and the account's
 * name keys its break, its walls and the tick's spread: renamed to its holder
 * for one tick, an account on break would read as room. A permanent failure
 * stands, because the operator changed something.
 */
export const keepAnswered = (known: LoginReading, fresh: LoginReading): LoginReading => ({
  sole: new Map(
    [...fresh.sole].map(([program, spends]) => {
      const kept = known.sole.get(program);
      return [
        program,
        isTransient(spends) && kept !== undefined && !isTransient(kept) ? kept : spends,
      ];
    }),
  ),
  opencode: Option.map(fresh.opencode, (connections) =>
    Result.isFailure(connections) && isTransient(connections.failure)
      ? Option.getOrElse(
          Option.filter(known.opencode, (kept) => Result.isSuccess(kept)),
          () => connections,
        )
      : connections,
  ),
});

const isTransient = (spends: Spends): boolean => spends._tag === "Unread" && !spends.permanent;

/** The account a seat on `route` spends, by the logins in `reading`. */
export const spendsOf = (route: Route, reading: LoginReading): Spends =>
  Match.value(route).pipe(
    Match.tagsExhaustive({
      Program: ({ program }) =>
        reading.sole.get(program) ??
        unread(`${program} login`, "the login was not read this tick", false),
      Antigravity: ({ group }) => {
        const base =
          reading.sole.get("antigravity") ??
          unread("antigravity login", "the login was not read this tick", false);
        return base._tag === "Account" ? spendsAccount({ vendor: "google", login: group }) : base;
      },
      Opencode: ({ provider }) =>
        Option.match(reading.opencode, {
          onNone: () =>
            unread(`opencode ${provider} login`, "the login was not read this tick", false),
          onSome: Result.match({
            onFailure: (failure) =>
              failure._tag === "Unread"
                ? unread(`opencode ${provider} login`, failure.reason, failure.permanent)
                : failure,
            onSuccess: (connections) => opencodeAccount(provider, connections),
          }),
        }),
      None: ({ holder, reason }) => unread(holder, reason, true),
    }),
  );

/**
 * The account opencode's connection for `provider` spends.
 *
 * The method alone does not name the kind: opencode connects its go plan by
 * key and its zen balance by oauth, so the provider id decides first and the
 * method only where a vendor offers both kinds.
 */
export const opencodeAccount = (provider: string, connections: Connections): Spends => {
  const holder = `opencode ${provider} login`;
  const method = connections.get(provider);
  if (method === undefined) {
    return unread(holder, `opencode holds no connection for ${provider}`, true);
  }
  const unnamed = () =>
    unread(holder, `opencode connects ${provider} by a method foreman does not name`, true);
  const byMethod = (vendor: "anthropic" | "openai") =>
    method === "oauth"
      ? spendsAccount({ vendor, login: "subscription" })
      : method === "key"
        ? spendsAccount({ vendor, login: "key" })
        : unnamed();
  return Match.value(provider).pipe(
    Match.when("opencode-go", () => spendsAccount({ vendor: "opencode", login: "go" })),
    Match.when("opencode", () => spendsAccount({ vendor: "opencode", login: "zen" })),
    Match.when("anthropic", () => byMethod("anthropic")),
    Match.when("openai", () => byMethod("openai")),
    Match.when("github-copilot", () =>
      spendsAccount({ vendor: "github-copilot", login: "subscription" }),
    ),
    Match.when("openrouter", () => spendsAccount({ vendor: "openrouter", login: "key" })),
    Match.when("zai-coding-plan", () => spendsAccount({ vendor: "zai", login: "coding-plan" })),
    Match.when("zai", () => spendsAccount({ vendor: "zai", login: "key" })),
    Match.orElse(() =>
      method === "key" || method === "oauth"
        ? spendsAccount({ vendor: "other", provider, login: method })
        : unnamed(),
    ),
  );
};

// ------------------------------------------------------------ status output
//
// Each decoder reads only the fields that name the login kind. The status
// commands also print an email, an organisation and paths, and codex prints a
// masked key: none of it is decoded, and no failure echoes the output.

const ClaudeStatus = S.Struct({
  loggedIn: S.Boolean,
  authMethod: S.String,
  apiProvider: S.String,
});

/** The account `claude auth status` (JSON) names. It prints JSON whether or not it is signed in. */
export const claudeLoginFrom = (stdout: string): Spends => {
  const holder = "claude login";
  return Option.match(S.decodeOption(S.fromJsonString(ClaudeStatus))(stdout.trim()), {
    onNone: () =>
      unread(holder, "claude auth status answered in a shape foreman cannot read", false),
    onSome: (status) =>
      !status.loggedIn
        ? unread(holder, "claude is not signed in — run claude auth login", true)
        : status.apiProvider !== "firstParty"
          ? unread(
              holder,
              "claude bills a cloud provider, which foreman names no account for",
              true,
            )
          : status.authMethod === "claude.ai"
            ? spendsAccount({ vendor: "anthropic", login: "subscription" })
            : status.authMethod === "api_key"
              ? spendsAccount({ vendor: "anthropic", login: "key" })
              : unread(holder, "claude signs in by a method foreman does not name", true),
  });
};

/**
 * The account `codex login status` names. codex writes the line to stderr, and
 * a key login prints the key masked, so only the line's start is matched.
 */
export const codexLoginFrom = (output: string): Spends => {
  const holder = "codex login";
  const line = output
    .split("\n")
    .map((one) => one.trim())
    .find(
      (one) =>
        one.startsWith("Logged in using") ||
        one.startsWith("API key configured") ||
        one.startsWith("Not logged in"),
    );
  if (line === undefined) {
    return unread(holder, "codex login status answered in a shape foreman cannot read", false);
  }
  if (line.startsWith("Not logged in")) {
    return unread(holder, "codex is not signed in — run codex login", true);
  }
  if (line.startsWith("Logged in using ChatGPT")) {
    return spendsAccount({ vendor: "openai", login: "subscription" });
  }
  return line.startsWith("API key configured") || line.startsWith("Logged in using an API key")
    ? spendsAccount({ vendor: "openai", login: "key" })
    : unread(holder, "codex signs in by a method foreman does not name", true);
};

const CursorStatus = S.Struct({ isAuthenticated: S.Boolean });

/**
 * The account `cursor-agent status --format json` names. It says whether a
 * session is signed in and nothing about the kind, and a session login is the
 * plan the cursor probe reads, so a signed-in session is the subscription.
 */
export const cursorLoginFrom = (stdout: string): Spends => {
  const holder = "cursor login";
  return Option.match(S.decodeOption(S.fromJsonString(CursorStatus))(stdout.trim()), {
    onNone: () =>
      unread(holder, "cursor-agent status answered in a shape foreman cannot read", false),
    onSome: (status) =>
      status.isAuthenticated
        ? spendsAccount({ vendor: "cursor", login: "subscription" })
        : unread(holder, "cursor-agent is not signed in — run cursor-agent login", true),
  });
};

/**
 * The account `agy login --status` names. Only the exit code is read: exit 0
 * means signed in, exit 1 means signed out, and stdout (which prints the email)
 * is ignored.
 */
export const antigravityLoginFrom = (exitCode: number): Spends => {
  const holder = "antigravity login";
  if (exitCode === 0) return spendsAccount({ vendor: "google", login: "gemini" });
  if (exitCode === 1) return unread(holder, "agy is not signed in — run agy login", true);
  return unread(holder, "agy login --status failed", false);
};

const OpencodeAuthList = S.Array(
  S.Struct({
    id: S.String,
    connections: S.Array(S.Struct({ method: S.String })),
  }),
);

/**
 * opencode's connections, from `opencode auth list --format json`. A provider
 * with several connections is read by its first, the one opencode lists first.
 */
export const opencodeConnectionsFrom = (stdout: string): Result.Result<Connections, Spends> =>
  Option.match(S.decodeOption(S.fromJsonString(OpencodeAuthList))(stdout.trim()), {
    onNone: () =>
      Result.fail(
        unread(
          "opencode login",
          "opencode auth list answered in a shape foreman cannot read",
          false,
        ),
      ),
    onSome: (providers) =>
      Result.succeed(
        new Map(
          providers.flatMap((provider) =>
            provider.connections[0] === undefined
              ? []
              : [[provider.id, provider.connections[0].method] as const],
          ),
        ),
      ),
  });
