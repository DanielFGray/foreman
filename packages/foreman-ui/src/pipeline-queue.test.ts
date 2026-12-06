import { assert, describe, it } from "@effect/vitest";
import type { PipelineChange } from "foreman/pipeline-edit";
import { pipelineQueue, setPipelineCalls, type PipelineOutcome } from "./pipeline-queue.ts";

const EDIT: PipelineChange = { _tag: "Remove", id: "climb" };

/** Resolves the next time the event loop is free, after the queue's await. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("pipeline request queue", () => {
  it("drops the Save after a refused edit but still runs the Discard", async () => {
    const sent: Array<string> = [];
    let discarded: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      discarded = resolve;
    });
    setPipelineCalls({
      edit: async () => {
        sent.push("edit");
        return { _tag: "Failed", reason: "branch is not in the pipeline" };
      },
      save: async (): Promise<PipelineOutcome<string>> => {
        sent.push("save");
        return { _tag: "Ok", value: "amux" };
      },
      discard: async (): Promise<PipelineOutcome<string>> => {
        sent.push("discard");
        discarded();
        return { _tag: "Ok", value: "amux" };
      },
    });
    const queue = pipelineQueue("queue-test-refused-edit");

    queue.enqueue({ _tag: "Edit", change: EDIT }, "across");
    queue.enqueue({ _tag: "Save" }, "across");
    queue.enqueue({ _tag: "Discard" }, "across");

    await done;
    await settle();

    // The edits replayed over the refused one go, and so does a Save that
    // would write that incomplete set; the Discard does not depend on them.
    assert.deepStrictEqual(sent, ["edit", "discard"]);
    assert.deepStrictEqual(queue.snapshot().pending, []);
    assert.strictEqual(queue.snapshot().message, "Discarded.");
  });
});
