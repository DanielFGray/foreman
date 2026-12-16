import { describe, expect, test } from "@effect/vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { RunCommits } from "tasks";
import { attachable, parseRange, rangeBetween } from "./runs-commits.ts";
import { Repository } from "./repository.ts";

const refusal = <A>(effect: Effect.Effect<A, unknown, Repository>) =>
  Effect.runPromise(effect.pipe(Effect.flip, Effect.provide(Repository.Default)));

const rangeIn = (directory: string, spec: string, since?: Date) =>
  Effect.runPromise(rangeBetween(directory, spec, since).pipe(Effect.provide(Repository.Default)));

/** A repository whose commits carry the dates a test gives, so a time bound has something to bound. */
const repo = async () => {
  const root = await mkdtemp(join(tmpdir(), "foreman-range-"));
  const sh = async (when: string | undefined, ...args: Array<string>) => {
    const env = when === undefined ? process.env : { ...process.env, GIT_COMMITTER_DATE: when };
    const out = await Bun.$`git -C ${root} ${args}`.env(env).quiet();
    return out.stdout.toString().trim();
  };
  await sh(undefined, "init", "-q", "-b", "main");
  await sh(undefined, "config", "user.email", "foreman@test");
  await sh(undefined, "config", "user.name", "foreman");
  const commit = async (file: string, when: string) => {
    await writeFile(join(root, file), `${file}\n`);
    await sh(undefined, "add", file);
    await sh(when, "commit", "-qm", file);
    return sh(undefined, "rev-parse", "HEAD");
  };
  return { root, sh, commit };
};

describe("parseRange", () => {
  test("splits <base>..<tip> into its two revisions", async () => {
    expect(await Effect.runPromise(parseRange("afd12b7..b021d7e"))).toEqual({
      base: "afd12b7",
      tip: "b021d7e",
    });
  });

  test.each(["abc", "..abc", "abc..", "a..b..c", "a...b", ""])(
    "refuses %p, which is not two revisions joined by ..",
    async (spec) => {
      const error = await Effect.runPromise(parseRange(spec).pipe(Effect.flip));
      expect(error.detail).toContain("--range must be <base>..<tip>");
    },
  );
});

describe("rangeBetween", () => {
  test("reads the commits after base up to tip, oldest first, from a checkout that has since landed and removed the branch", async () => {
    const { root, sh, commit } = await repo();
    try {
      const base = await commit("base.txt", "2026-12-13T09:00:00Z");
      await sh(undefined, "checkout", "-q", "-b", "batch");
      const one = await commit("one.txt", "2026-12-13T10:00:00Z");
      const two = await commit("two.txt", "2026-12-13T10:30:00Z");
      await sh(undefined, "checkout", "-q", "main");
      await sh("2026-12-13T11:00:00Z", "merge", "-q", "--ff-only", "batch");
      await sh(undefined, "branch", "-q", "-D", "batch");
      const range = await rangeIn(root, `${base.slice(0, 8)}..${two.slice(0, 8)}`);
      expect(range.forkPoint).toBe(base);
      expect(range.commits.map((c) => c.commit)).toEqual([one, two]);
      expect(range.commits.every((c) => /^[0-9a-f]{40}$/.test(c.patchId ?? ""))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("leaves out commits that predate the run, as the ledger does for a range it reads itself", async () => {
    const { root, commit } = await repo();
    try {
      const base = await commit("base.txt", "2026-12-13T08:00:00Z");
      await commit("earlier.txt", "2026-12-13T09:00:00Z");
      const mine = await commit("mine.txt", "2026-12-13T11:00:00Z");
      const range = await rangeIn(root, `${base}..${mine}`, new Date("2026-12-13T10:00:00Z"));
      expect(range.commits.map((c) => c.commit)).toEqual([mine]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a range with no commit since the run started, rather than storing nothing", async () => {
    const { root, commit } = await repo();
    try {
      const base = await commit("base.txt", "2026-12-13T08:00:00Z");
      const tip = await commit("old.txt", "2026-12-13T09:00:00Z");
      const error = await refusal(
        rangeBetween(root, `${base}..${tip}`, new Date("2026-12-13T10:00:00Z")),
      );
      expect(String(Object.values(error as object))).toContain("holds no commits");
      const same = await refusal(rangeBetween(root, `${tip}..${tip}`));
      expect(String(Object.values(same as object))).toContain("holds no commits");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a revision the checkout does not hold, and names it", async () => {
    const { root, commit } = await repo();
    try {
      const base = await commit("base.txt", "2026-12-13T08:00:00Z");
      const error = await refusal(rangeBetween(root, `${base}..0000000`));
      expect(String(Object.values(error as object))).toContain("0000000 names no commit");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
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
  test("takes an author run with no range, and bounds it by the run's start", async () => {
    expect(await Effect.runPromise(attachable(7, recorded()))).toEqual({
      project: "foreman",
      since: new Date("2026-12-13T10:00:00Z"),
    });
  });

  test("takes a run the backfill seeded with a commit and no fork point", async () => {
    const seeded = recorded({ commits: [{ commit: "abc", patchId: Option.none() }] });
    expect((await Effect.runPromise(attachable(7, seeded))).project).toBe("foreman");
  });

  test("refuses a run that does not exist", async () => {
    const error = await Effect.runPromise(attachable(7, Option.none()).pipe(Effect.flip));
    expect(error.detail).toBe("no run 7");
  });

  test("refuses a review run, which writes no commits", async () => {
    const error = await Effect.runPromise(
      attachable(7, recorded({ work: "review" })).pipe(Effect.flip),
    );
    expect(error.detail).toContain("only author runs");
  });

  test("takes a run whose fork point is stored with no commits, the mark of a record made after the branch landed", async () => {
    const landed = recorded({ forkPoint: Option.some("aed3870000") });
    expect((await Effect.runPromise(attachable(7, landed))).project).toBe("foreman");
  });

  test("refuses a run that already has commits and a fork point, and does not replace them", async () => {
    const error = await Effect.runPromise(
      attachable(
        7,
        recorded({
          forkPoint: Option.some("afd12b7000"),
          commits: [{ commit: "abc", patchId: Option.none() }],
        }),
      ).pipe(Effect.flip),
    );
    expect(error.detail).toContain("already has a range, forked from afd12b70");
  });
});
