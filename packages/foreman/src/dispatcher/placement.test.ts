import { describe, expect, test } from "@effect/vitest";
import { awaitingLanding, readyToLand } from "./placement.ts";
import { place } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { authoredOn } from "../task-fixture.ts";
import { approvedTask, namedApproval, task, underReview, worker } from "./test-fixtures.ts";
import { EXAMPLE_PIPELINES } from "../pipeline-fixture.ts";

describe("landing a reviewed branch", () => {
  test("waits for a reviewer that is still finishing its turn", () => {
    const approved = approvedTask("ts-123456");

    // The pane stays "working" from the moment the reviewer writes its verdict
    // until its whole turn ends. Landing inside that window closes the
    // workspace with `worktree remove --force` and deletes the directory the
    // reviewer is standing in.
    expect(readyToLand(EXAMPLE_PIPELINES.worktree, approved, worker("working"))).toBe(false);
    expect(readyToLand(EXAMPLE_PIPELINES.worktree, approved, worker("settled"))).toBe(true);
    expect(readyToLand(EXAMPLE_PIPELINES.worktree, approved, undefined)).toBe(true);
  });

  test("an approval whose run is still open waits for settle to close it", () => {
    const named = namedApproval("ts-123456");

    // The task stands at the review, ended: settle closes the run once the
    // pane is idle, and does not read it as a reviewer that stopped with no
    // exit. Only then does it stand at the land.
    expect(readyToLand(EXAMPLE_PIPELINES.worktree, named, worker("settled"))).toBe(false);
    expect(awaitingLanding(EXAMPLE_PIPELINES.worktree, named)).toBe(false);
    const placement = place(EXAMPLE_PIPELINES.worktree, factsOf(named, EXAMPLE_PIPELINES.worktree));
    expect(placement._tag === "At" && `${placement.node.id} ${placement.state}`).toBe(
      "review ended",
    );
  });

  test("ignores a task without a verdict, and one that already left the pipeline", () => {
    expect(awaitingLanding(EXAMPLE_PIPELINES.worktree, underReview("ts-123456"))).toBe(false);
    // Back in the queue: placement is outside once the status is open.
    expect(awaitingLanding(EXAMPLE_PIPELINES.worktree, approvedTask("ts-123456", "open"))).toBe(
      false,
    );
  });

  test("lands nothing on size or priority alone", () => {
    // A branch reaches the operator's checkout on a reviewer's verdict and
    // nothing else, however small the task that produced it says it is.
    expect(
      awaitingLanding(
        EXAMPLE_PIPELINES.worktree,
        authoredOn(task("ts-123456", ["trivial"]), "opencode"),
      ),
    ).toBe(false);
    expect(
      awaitingLanding(
        EXAMPLE_PIPELINES.worktree,
        authoredOn(task("ts-123456", [], "in_progress", 3), "opencode"),
      ),
    ).toBe(false);
  });
});
