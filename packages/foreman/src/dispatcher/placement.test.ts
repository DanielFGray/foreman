import { describe, expect, test } from "bun:test";
import { DateTime } from "effect";
import { awaitingLanding, handoffExpired, readyToLand, strandedOf } from "./placement.ts";
import { place, STANDARD_PIPELINES } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { authoredOn } from "../task-fixture.ts";
import type { Item } from "../records.ts";
import { approvedTask, namedApproval, task, underReview, worker } from "./test-fixtures.ts";

describe("landing a reviewed branch", () => {
  test("waits for a reviewer that is still finishing its turn", () => {
    const approved = approvedTask("ts-123456");

    // The pane stays "working" from the moment the reviewer writes its verdict
    // until its whole turn ends. Landing inside that window closes the
    // workspace with `worktree remove --force` and deletes the directory the
    // reviewer is standing in.
    expect(readyToLand(STANDARD_PIPELINES.worktree, approved, worker("working"))).toBe(false);
    expect(readyToLand(STANDARD_PIPELINES.worktree, approved, worker("settled"))).toBe(true);
    expect(readyToLand(STANDARD_PIPELINES.worktree, approved, undefined)).toBe(true);
  });

  test("an approval whose run is still open waits for settle to close it", () => {
    const named = namedApproval("ts-123456");

    // The task stands at the review, ended: settle closes the run once the
    // pane is idle, and does not read it as a reviewer that stopped with no
    // exit. Only then does it stand at the land.
    expect(readyToLand(STANDARD_PIPELINES.worktree, named, worker("settled"))).toBe(false);
    expect(awaitingLanding(STANDARD_PIPELINES.worktree, named)).toBe(false);
    const placement = place(
      STANDARD_PIPELINES.worktree,
      factsOf(named, STANDARD_PIPELINES.worktree),
    );
    expect(placement._tag === "At" && `${placement.node.id} ${placement.state}`).toBe(
      "review ended",
    );
  });

  test("ignores a task without a verdict, and one that already left the pipeline", () => {
    expect(awaitingLanding(STANDARD_PIPELINES.worktree, underReview("ts-123456"))).toBe(false);
    // Back in the queue: placement is outside once the status is open.
    expect(awaitingLanding(STANDARD_PIPELINES.worktree, approvedTask("ts-123456", "open"))).toBe(
      false,
    );
  });

  test("lands nothing on size or priority alone", () => {
    // A branch reaches the operator's checkout on a reviewer's verdict and
    // nothing else, however small the task that produced it says it is.
    expect(
      awaitingLanding(
        STANDARD_PIPELINES.worktree,
        authoredOn(task("ts-123456", ["trivial"]), "opencode"),
      ),
    ).toBe(false);
    expect(
      awaitingLanding(
        STANDARD_PIPELINES.worktree,
        authoredOn(task("ts-123456", [], "in_progress", 3), "opencode"),
      ),
    ).toBe(false);
  });
});

describe("the author's pane after a handoff", () => {
  const at = (item: Item, when: Date): Item => ({ ...item, lastActivityAt: when });
  const cutoff = DateTime.fromDateUnsafe(new Date("2026-08-15T12:00:00Z"));

  test("keeps a fresh handoff alive for a reviewer to coach", () => {
    // The author's session is the only place its context exists, and a
    // mechanical finding sent back to it costs a fraction of the rung climb
    // that would otherwise re-derive all of it.
    const handed = at(
      authoredOn(task("ts-123456", []), "opencode"),
      new Date("2026-08-15T12:15:00Z"),
    );

    expect(handoffExpired(handed, cutoff)).toBe(false);
  });

  test("closes one nobody reached inside the window", () => {
    // A second resident model per task in review is the cost, so a review
    // backlog must not accumulate one for every task waiting in it.
    const stranded = at(
      authoredOn(task("ts-123456", []), "opencode"),
      new Date("2026-08-15T11:15:00Z"),
    );

    expect(handoffExpired(stranded, cutoff)).toBe(true);
  });
});

describe("strandedOf", () => {
  const managed = new Set(["foreman"]);

  test("groups authored mid-pipeline tasks outside the managed set, one row per project", () => {
    const older = {
      ...authoredOn(task("ts-old", [], "in_progress", 1, "pg-sourcerer"), "opencode"),
      lastActivityAt: new Date("2026-08-01T00:00:00Z"),
    };
    const newer = {
      ...authoredOn(task("ts-new", [], "in_progress", 1, "pg-sourcerer"), "opencode"),
      lastActivityAt: new Date("2026-08-20T00:00:00Z"),
    };
    const other = authoredOn(task("ts-amux", [], "in_progress", 1, "amux"), "opencode");
    const stillManaged = authoredOn(task("ts-live", [], "in_progress"), "opencode");
    const handClaim = task("ts-hand", [], "in_progress", 1, "ghost");

    expect(
      strandedOf([older, newer, other, stillManaged, handClaim], managed).map((row) => ({
        project: row.project,
        tasks: row.tasks.map((task) => task.id),
      })),
    ).toEqual([
      { project: "amux", tasks: ["ts-amux"] },
      { project: "pg-sourcerer", tasks: ["ts-old", "ts-new"] },
    ]);
  });

  test("is empty when every authored claim sits in a managed project", () => {
    expect(
      strandedOf([authoredOn(task("ts-live", [], "in_progress"), "opencode")], managed),
    ).toEqual([]);
  });
});
