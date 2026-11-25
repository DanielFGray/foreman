import { Database } from "bun:sqlite";
import { Effect, Option, Schema as S } from "effect";

/**
 * The credentials opencode holds, read where opencode v2 keeps them: the
 * `credential` table of its own database. Its older `auth.json` is a copy
 * opencode no longer writes, so a key read from it goes stale while opencode
 * keeps working.
 *
 * Foreman only reads. opencode renews its own console login, and a second
 * writer would race it for the refresh token.
 */
export const readOpencodeCredentials = (
  database: string,
): Effect.Effect<ReadonlyMap<string, OpencodeCredential>, OpencodeCredentialsError> =>
  Effect.try({
    try: () => {
      const db = new Database(database, { readonly: true });
      try {
        return db
          .query<CredentialRow, []>(
            "SELECT integration_id AS integration, value, active, time_updated AS updated FROM credential",
          )
          .all();
      } finally {
        db.close();
      }
    },
    catch: (cause) => new OpencodeCredentialsError({ database, detail: String(cause) }),
  }).pipe(Effect.map(credentialsFrom));

/** Where opencode keeps its database for the user whose home this is. */
export const opencodeDatabase = (home: string): string =>
  `${home}/.local/share/opencode/opencode.db`;

/**
 * The token that reads a Go subscription's usage. The usage endpoint answers
 * for the account, so the console login serves every opencode provider, and
 * opencode keeps it current. A provider key is used only when no console login
 * is held.
 */
export const usageToken = (
  credentials: ReadonlyMap<string, OpencodeCredential>,
  provider: string,
  now: number,
): Result => {
  const console = credentials.get(CONSOLE);
  if (console?.type === "oauth")
    return console.expires > now
      ? { token: console.access }
      : {
          refused: `the opencode console login expired at ${new Date(console.expires).toISOString()}; opencode renews it on its next run`,
        };
  const own = credentials.get(provider);
  if (own?.type === "api") return { token: own.key };
  return { refused: `no opencode console login or ${provider} key in opencode's database` };
};

/**
 * One credential per integration. opencode marks the one in use `active`;
 * a row with no mark is the only one its integration has, so the newest row
 * wins among unmarked ones. A row whose value is neither shape is skipped.
 */
export const credentialsFrom = (
  rows: ReadonlyArray<CredentialRow>,
): ReadonlyMap<string, OpencodeCredential> => {
  const ranked = rows
    .filter((row) => row.integration !== null)
    .toSorted((a, b) => (a.active ?? 0) - (b.active ?? 0) || a.updated - b.updated);
  const chosen = new Map<string, OpencodeCredential>();
  for (const row of ranked)
    Option.match(decodeValue(row.value), {
      onNone: () => undefined,
      onSome: (credential) => chosen.set(row.integration ?? "", credential),
    });
  return chosen;
};

export class OpencodeCredentialsError extends S.TaggedError<OpencodeCredentialsError>()(
  "OpencodeCredentialsError",
  { database: S.String, detail: S.String },
) {}

const OpencodeCredential = S.Union([
  S.Struct({ type: S.Literal("api"), key: S.String }),
  S.Struct({ type: S.Literal("oauth"), access: S.String, expires: S.Finite }),
]);
export type OpencodeCredential = typeof OpencodeCredential.Type;

export interface CredentialRow {
  readonly integration: string | null;
  readonly value: string;
  readonly active: number | null;
  readonly updated: number;
}

type Result = { readonly token: string } | { readonly refused: string };

/** The integration opencode names its console sign-in. */
const CONSOLE = "opencode";

const decodeValue = S.decodeUnknownOption(S.fromJsonString(OpencodeCredential));
