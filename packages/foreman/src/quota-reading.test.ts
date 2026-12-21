import { afterEach, describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { spendsAccount, spendsName } from "./account.ts";
import { EMPTY_FLEET } from "./dispatcher/index.ts";
import { Paths } from "./paths.ts";
import { publishedOf } from "./published.ts";
import { Quota } from "./quota.ts";
import { quotaOn } from "./quota-reading.ts";
import { holdLock, lockPath, quotaProbeLockPath } from "./serve-lock.ts";

const roots: Array<string> = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

const spends = spendsAccount({ vendor: "anthropic", login: "subscription" });
const codexSpends = spendsAccount({ vendor: "openai", login: "subscription" });
const pathsAt = (root: string, path: string) =>
  Layer.succeed(Paths, {
    configDirectory: root,
    configFile: join(root, "config.jsonc"),
    policy: join(root, "policy.json"),
    pipelines: join(root, "pipelines.json"),
    drafts: join(root, "drafts.json"),
    commands: join(root, "commands.json"),
    floorLayout: join(root, "floor.json"),
    published: path,
    checkouts: join(root, "checkouts"),
    worktrees: join(root, "worktrees"),
    linearToken: join(root, "token.json"),
  });

describe("one-shot quota reading", () => {
  it.live("reads serve's published account while serve holds its lock", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "foreman-quota-reading-"));
      roots.push(root);
      const path = join(root, "state.json");
      const published = {
        ...publishedOf(EMPTY_FLEET, Option.some({ state: "running" as const })),
        observedAt: new Date().toISOString(),
        accounts: [
          {
            account: spendsName(spends),
            vendor: "anthropic",
            login: "subscription",
            plan: "pro",
            unreadable: null,
            windows: [{ window: "seven_day", usedPercent: 15, resetsAt: null }],
            onBreak: null,
            holds: [],
            rungs: [],
            reviewers: [],
          },
        ],
      };
      writeFileSync(path, JSON.stringify(published));
      let probes = 0;
      const fallback = Layer.succeed(Quota, {
        usage: () =>
          Effect.sync(() => {
            probes += 1;
            return { account: spendsName(spends), plan: undefined, allowances: [] };
          }),
      });
      const paths = pathsAt(root, path);

      const result = yield* Effect.scoped(
        holdLock(lockPath(path)).pipe(
          Effect.andThen(holdLock(quotaProbeLockPath(path))),
          Effect.andThen(Quota.use((quota) => quota.usage(spends))),
        ),
      ).pipe(
        Effect.provide(
          quotaOn(fallback).pipe(Layer.provideMerge(paths), Layer.provideMerge(BunServices.layer)),
        ),
      );

      expect(probes).toBe(0);
      expect(result).toEqual({
        account: spendsName(spends),
        plan: "pro",
        allowances: [{ window: "seven_day", usedPercent: 15, resetsAt: undefined }],
      });
    }),
  );

  it.live("probes directly when serve is not running", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "foreman-quota-reading-"));
      roots.push(root);
      const path = join(root, "state.json");
      let probes = 0;
      const fallback = Layer.succeed(Quota, {
        usage: () =>
          Effect.sync(() => {
            probes += 1;
            return {
              account: spendsName(codexSpends),
              plan: undefined,
              allowances: [{ window: "weekly", usedPercent: 7, resetsAt: undefined }],
            };
          }),
      });
      const result = yield* Quota.use((quota) => quota.usage(codexSpends)).pipe(
        Effect.provide(
          quotaOn(fallback).pipe(
            Layer.provideMerge(pathsAt(root, path)),
            Layer.provideMerge(BunServices.layer),
          ),
        ),
      );

      expect(probes).toBe(1);
      expect(result.allowances[0]?.usedPercent).toBe(7);
    }),
  );

  it.live("a one-shot command never probes Claude when serve is absent", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "foreman-quota-reading-"));
      roots.push(root);
      let probes = 0;
      const fallback = Layer.succeed(Quota, {
        usage: () =>
          Effect.sync(() => {
            probes += 1;
            return { account: spendsName(spends), plan: undefined, allowances: [] };
          }),
      });
      const result = yield* Quota.use((quota) => quota.usage(spends).pipe(Effect.option)).pipe(
        Effect.provide(
          quotaOn(fallback).pipe(
            Layer.provideMerge(pathsAt(root, join(root, "state.json"))),
            Layer.provideMerge(BunServices.layer),
          ),
        ),
      );

      expect(probes).toBe(0);
      expect(Option.isNone(result)).toBe(true);
    }),
  );
});
