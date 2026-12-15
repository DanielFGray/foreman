import { BunServices } from "@effect/platform-bun";
import { Clock, Duration, Effect, FileSystem, Layer, Schema as S, Semaphore } from "effect";
import { spendsName, type Spends } from "./account.ts";
import { Paths } from "./paths.ts";
import { Published } from "./published-schema.ts";
import { Quota, QuotaError, USAGE_REFRESH_INTERVAL, type Usage } from "./quota.ts";
import { holdQuotaProbeLock, LockError, ServeRunning } from "./serve-lock.ts";

/**
 * One-shot readers use serve's latest published account while it owns the
 * probe. They probe directly only when no serve holds the state-file lock.
 */
export const quotaOn = (probe: Layer.Layer<Quota>) =>
  Layer.effect(
    Quota,
    Effect.gen(function* () {
      const fallback = yield* Quota;
      const paths = yield* Paths;
      const fs = yield* FileSystem.FileSystem;
      const probePermit = Semaphore.makeUnsafe(1);

      const usage = (spends: Spends): Effect.Effect<Usage, QuotaError> =>
        probePermit.withPermit(readOrProbe(spends));

      const readOrProbe = (spends: Spends): Effect.Effect<Usage, QuotaError> =>
        Effect.scoped(
          holdQuotaProbeLock(paths.published).pipe(
            Effect.flatMap(() =>
              isClaudeSubscription(spends)
                ? Effect.fail(
                    new QuotaError({
                      account: spendsName(spends),
                      detail: "Claude quota is read by foreman serve",
                      permanent: false,
                    }),
                  )
                : fallback.usage(spends),
            ),
          ),
        ).pipe(
          Effect.catchTag("ServeRunning", () => publishedUsage(spends, paths.published, fs)),
          Effect.catchTag("LockError", (error) => Effect.fail(quotaError(spends, error))),
        );

      return { usage };
    }),
  ).pipe(Layer.provide(probe), Layer.provide(BunServices.layer));

const quotaError = (spends: Spends, error: Error) =>
  new QuotaError({ account: spendsName(spends), detail: error.message, permanent: false });

const isClaudeSubscription = (spends: Spends): boolean =>
  spends._tag === "Account" &&
  spends.account.vendor === "anthropic" &&
  spends.account.login === "subscription";

const publishedUsage = (spends: Spends, path: string, fs: FileSystem.FileSystem) =>
  Effect.gen(function* () {
    const account = spendsName(spends);
    const published = yield* fs.readFileString(path).pipe(
      Effect.flatMap(S.decodeUnknownEffect(S.fromJsonString(Published))),
      Effect.mapError(
        (error) =>
          new QuotaError({
            account,
            detail: `serve's published quota reading is unavailable: ${String(error)}`,
            permanent: false,
          }),
      ),
    );
    const observedAt = published.observedAt === null ? NaN : Date.parse(published.observedAt);
    const age = (yield* Clock.currentTimeMillis) - observedAt;
    if (
      published.dispatcher === null ||
      !Number.isFinite(observedAt) ||
      age < 0 ||
      age > Duration.toMillis(USAGE_REFRESH_INTERVAL)
    ) {
      return yield* new QuotaError({
        account,
        detail: "serve's published quota reading is stale",
        permanent: false,
      });
    }

    const row = published.accounts.find((candidate) => candidate.account === account);
    if (row === undefined) {
      return yield* new QuotaError({
        account,
        detail: "serve has no published usage for this account yet",
        permanent: false,
      });
    }
    if (row.unreadable !== null) {
      return yield* new QuotaError({ account, detail: row.unreadable, permanent: false });
    }

    return {
      account,
      plan: row.plan ?? undefined,
      allowances: row.windows.map(({ window, usedPercent, resetsAt }) => ({
        window,
        usedPercent,
        resetsAt: resetsAt === null ? undefined : new Date(resetsAt),
      })),
    };
  });
