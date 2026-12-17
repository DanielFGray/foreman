import { describe, expect, it, layer } from "@effect/vitest";
import { join } from "node:path";
import { Effect, FileSystem, Layer, Option } from "effect";
import { BunServices } from "@effect/platform-bun";
import type { RunCommits } from "tasks";
import { attachable, parseRange, rangeBetween } from "./runs-commits.ts";
import { Repository } from "./repository.ts";
import { gitWith } from "./git-fixture.ts";

const services = Layer.mergeAll(Repository.Default, BunServices.layer);

/** A repository whose commits carry the dates a test gives, so a time bound has something to bound. */
const repo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-range-" });
  const sh = (when: string | undefined, ...args: Array<string>) =>
    gitWith(root, when === undefined ? {} : { GIT_COMMITTER_DATE: when }, ...args);
  yield* sh(undefined, "init", "-q", "-b", "main");
  const commit = (file: string, when: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(join(root, file), `${file}\n`);
      yield* sh(undefined, "add", file);
      yield* sh(when, "commit", "-qm", file);
      return yield* sh(undefined, "rev-parse", "HEAD");
    });
  return { root, sh, commit };
});

describe("parseRange", () => {
  it.live("splits <base>..<tip> into its two revisions", () =>
    Effect.gen(function* () {
      expect(yield* parseRange("afd12b7..b021d7e")).toEqual({
        base: "afd12b7",
        tip: "b021d7e",
      });
    }),
  );

  it.live.each(["abc", "..abc", "abc..", "a..b..c", "a...b", ""])(
    "refuses %p, which is not two revisions joined by ..",
    (spec) =>
      Effect.gen(function* () {
        const error = yield* parseRange(spec).pipe(Effect.flip);
        expect(error.detail).toContain("--range must be <base>..<tip>");
      }),
  );
});

layer(services, { excludeTestServices: true })("rangeBetween", (it) => {
  it.effect(
    "reads the commits after base up to tip, oldest first, from a checkout that has since landed and removed the branch",
    () =>
      Effect.gen(function* () {
        const { root, sh, commit } = yield* repo;
        const base = yield* commit("base.txt", "2026-12-13T09:00:00Z");
        yield* sh(undefined, "checkout", "-q", "-b", "batch");
        const one = yield* commit("one.txt", "2026-12-13T10:00:00Z");
        const two = yield* commit("two.txt", "2026-12-13T10:30:00Z");
        yield* sh(undefined, "checkout", "-q", "main");
        yield* sh("2026-12-13T11:00:00Z", "merge", "-q", "--ff-only", "batch");
        yield* sh(undefined, "branch", "-q", "-D", "batch");
        const range = yield* rangeBetween(root, `${base.slice(0, 8)}..${two.slice(0, 8)}`);
        expect(range.forkPoint).toBe(base);
        expect(range.commits.map((c) => c.commit)).toEqual([one, two]);
        expect(range.commits.every((c) => /^[0-9a-f]{40}$/.test(c.patchId ?? ""))).toBe(true);
      }),
  );

  it.effect(
    "leaves out commits that predate the run, as the ledger does for a range it reads itself",
    () =>
      Effect.gen(function* () {
        const { root, commit } = yield* repo;
        const base = yield* commit("base.txt", "2026-12-13T08:00:00Z");
        yield* commit("earlier.txt", "2026-12-13T09:00:00Z");
        const mine = yield* commit("mine.txt", "2026-12-13T11:00:00Z");
        const range = yield* rangeBetween(
          root,
          `${base}..${mine}`,
          new Date("2026-12-13T10:00:00Z"),
        );
        expect(range.commits.map((c) => c.commit)).toEqual([mine]);
      }),
  );

  it.effect(
    "refuses a range with no commit since the run started, rather than storing nothing",
    () =>
      Effect.gen(function* () {
        const { root, commit } = yield* repo;
        const base = yield* commit("base.txt", "2026-12-13T08:00:00Z");
        const tip = yield* commit("old.txt", "2026-12-13T09:00:00Z");
        const error = yield* Effect.flip(
          rangeBetween(root, `${base}..${tip}`, new Date("2026-12-13T10:00:00Z")),
        );
        expect(String(Object.values(error as object))).toContain("holds no commits");
        const same = yield* Effect.flip(rangeBetween(root, `${tip}..${tip}`));
        expect(String(Object.values(same as object))).toContain("holds no commits");
      }),
  );

  it.effect("refuses a revision the checkout does not hold, and names it", () =>
    Effect.gen(function* () {
      const { root, commit } = yield* repo;
      const base = yield* commit("base.txt", "2026-12-13T08:00:00Z");
      const error = yield* Effect.flip(rangeBetween(root, `${base}..0000000`));
      expect(String(Object.values(error as object))).toContain("0000000 names no commit");
    }),
  );
});

const recorded = (over: Partial<RunCommits> = {}): Option.Option<RunCommits> =>
  Option.some({
    project: "foreman",
    task: "ts-1",
    work: "build",
    model: Option.some("m1"),
    forkPoint: Option.none(),
    startedAt: Option.some(new Date("2026-12-13T10:00:00Z")),
    commits: [],
    ...over,
  });

describe("attachable", () => {
  it.live("takes an author run with no range, and bounds it by the run's start", () =>
    Effect.gen(function* () {
      expect(yield* attachable(7, recorded())).toEqual({
        project: "foreman",
        since: new Date("2026-12-13T10:00:00Z"),
      });
    }),
  );

  it.live("takes a run the backfill seeded with a commit and no fork point", () =>
    Effect.gen(function* () {
      const seeded = recorded({ commits: [{ commit: "abc", patchId: Option.none() }] });
      expect((yield* attachable(7, seeded)).project).toBe("foreman");
    }),
  );

  it.live("refuses a run that does not exist", () =>
    Effect.gen(function* () {
      const error = yield* attachable(7, Option.none()).pipe(Effect.flip);
      expect(error.detail).toBe("no run 7");
    }),
  );

  it.live("refuses a review run, which writes no commits", () =>
    Effect.gen(function* () {
      const error = yield* attachable(7, recorded({ work: "review" })).pipe(Effect.flip);
      expect(error.detail).toContain("only author runs");
    }),
  );

  it.live(
    "takes a run whose fork point is stored with no commits, the mark of a record made after the branch landed",
    () =>
      Effect.gen(function* () {
        const landed = recorded({ forkPoint: Option.some("aed3870000") });
        expect((yield* attachable(7, landed)).project).toBe("foreman");
      }),
  );

  it.live(
    "refuses a run that already has commits and a fork point, and does not replace them",
    () =>
      Effect.gen(function* () {
        const error = yield* attachable(
          7,
          recorded({
            forkPoint: Option.some("afd12b7000"),
            commits: [{ commit: "abc", patchId: Option.none() }],
          }),
        ).pipe(Effect.flip);
        expect(error.detail).toContain("already has a range, forked from afd12b70");
      }),
  );
});
