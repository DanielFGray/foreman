/**
 * Models foreman could register but has not: the models.dev catalog, kept to
 * the accounts the operator is signed in to.
 *
 * A login is read where its harness keeps it, as the quota probes do, and is
 * never copied. A candidate states what `foreman models add` needs (harness,
 * model id, provider, pool), because each harness names a model its own way:
 * opencode takes the catalog's `provider/model`, claude and codex take the bare
 * model id.
 */

import { Context, Effect, FileSystem, Layer, Option, Schema as S } from "effect";
import { HttpClient } from "effect/http";
import { catalogLayer, loadCatalog, type Catalog } from "./model-advice-catalog.ts";
import type { Candidate } from "./models-board.ts";
import type { CatalogError } from "./errors.ts";

/**
 * Every catalog model the operator's logins could run, registered or not: a
 * caller drops the ones its registry read already has. A port, so a page test
 * offers fixed candidates without the network or the operator's home.
 */
export class ModelCatalog extends Context.Service<
  ModelCatalog,
  { readonly candidates: Effect.Effect<ReadonlyArray<Candidate>, CatalogError> }
>()("foreman/ModelCatalog") {
  /** The models.dev catalog, or the `api.json` at `catalogPath`, and the logins in `$HOME`. */
  static readonly from = (catalogPath: Option.Option<string>) =>
    Layer.effect(
      ModelCatalog,
      Effect.gen(function* () {
        const context = yield* Effect.context<FileSystem.FileSystem | HttpClient.HttpClient>();
        return {
          candidates: Effect.gen(function* () {
            const loaded = yield* loadCatalog(catalogPath);
            const logins = yield* readLogins(process.env["HOME"] ?? "");
            return candidatesFrom(loaded.catalog, logins);
          }).pipe(Effect.provideContext(context)),
        };
      }),
    ).pipe(Layer.provide(catalogLayer));

  static readonly Default = ModelCatalog.from(Option.none());

  /** A catalog that offers `candidates` and reads nothing. */
  static readonly fixed = (candidates: ReadonlyArray<Candidate>) =>
    Layer.succeed(ModelCatalog, { candidates: Effect.succeed(candidates) });
}

/** One signed-in account: a harness that can run its catalog provider's models. */
export interface Login {
  readonly harness: string;
  /** The provider's id in models.dev. */
  readonly catalogProvider: string;
}

/** Candidates for every login: the catalog models of its provider that can call tools and are not deprecated. */
export const candidatesFrom = (
  catalog: Catalog,
  logins: ReadonlyArray<Login>,
): ReadonlyArray<Candidate> =>
  logins.flatMap((login) => {
    const provider = catalog[login.catalogProvider];
    if (provider?.models === undefined) return [];
    return Object.entries(provider.models).flatMap(([bare, entry]) => {
      if (entry.tool_call !== true || entry.status === "deprecated") return [];
      const model = login.harness === "opencode" ? `${login.catalogProvider}/${bare}` : bare;
      return [
        {
          model,
          harness: login.harness,
          provider: registryProviderOf(login),
          pool: provider.name ?? login.catalogProvider,
          modelsDev: `${login.catalogProvider}/${bare}`,
          name: entry.name ?? bare,
        },
      ];
    });
  });

/** The registry names codex's openai account `openai-codex`; every other provider keeps its catalog id. */
const registryProviderOf = (login: Login): string =>
  login.harness === "codex" ? "openai-codex" : login.catalogProvider;

const OpencodeAuth = S.Record(S.String, S.Unknown);

/**
 * The accounts the operator is signed in to. opencode names each provider it
 * holds a key for; claude and codex each hold one account, whose file is the
 * login. A missing or unreadable file is no login.
 */
export const readLogins = (
  home: string,
): Effect.Effect<ReadonlyArray<Login>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = (path: string) => fs.readFileString(`${home}/${path}`).pipe(Effect.option);
    const opencode = yield* text(".local/share/opencode/auth.json");
    const held = Option.match(opencode, {
      onNone: () => [] as string[],
      onSome: (raw) =>
        S.decodeUnknownOption(S.fromJsonString(OpencodeAuth))(raw).pipe(
          Option.map(Object.keys),
          Option.getOrElse(() => [] as string[]),
        ),
    });
    const claude = Option.isSome(yield* text(".claude/.credentials.json"));
    const codex = Option.isSome(yield* text(".codex/auth.json"));
    return [
      ...held.map((catalogProvider) => ({ harness: "opencode", catalogProvider })),
      ...(claude ? [{ harness: "claude", catalogProvider: "anthropic" }] : []),
      ...(codex ? [{ harness: "codex", catalogProvider: "openai" }] : []),
    ];
  });
