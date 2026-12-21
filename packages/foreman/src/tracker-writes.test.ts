import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Option } from "effect";
import { Tasks } from "tasks";
import type { GhResult } from "./github.ts";
import { fakeGh } from "./github-fixture.ts";
import { githubTracker, type IssueNode } from "./github-tracker.ts";
import { DEFAULT_POLICY, setProjectTracker } from "./policy.ts";
import { ScratchStore } from "./scratch-store.ts";
import { defineAdapter, routeByProject, supportOf, TasksTracker, type Adapter } from "./tracker.ts";

const ok = (stdout: string): GhResult => ({ exitCode: 0, stdout, stderr: "" });

const issue: IssueNode = {
  number: 1,
  title: "issue 1",
  body: "Body.\n\n## Definition of done\nIt works.",
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-02T00:00:00Z",
  closedAt: null,
  labels: { nodes: [{ name: "priority:1" }] },
  assignees: { nodes: [] },
  parent: null,
  subIssuesSummary: { total: 0 },
  issueType: null,
  blockedBy: { nodes: [] },
  comments: { nodes: [] },
};

/** A GitHub tracker over a fake `gh` that holds issue 1 of `o/r`, open with the priority label. */
const github = () => {
  const gh = fakeGh((args) => {
    if (args[1] === "graphql") {
      return ok(
        JSON.stringify({
          data: {
            repository: {
              issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue] },
            },
            rateLimit: { remaining: 4000, limit: 5000, resetAt: "2026-11-03T00:00:00Z" },
          },
        }),
      );
    }
    if (args.includes("repos/o/r/issues/1")) {
      return ok(
        `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ state: "open", labels: [{ name: "priority:1" }], assignees: [] })}`,
      );
    }
    return ok("");
  });
  const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
  return { calls: gh.calls, options: gh.options, tracker };
};

describe("supportOf", () => {
  it.live("names the writes the adapter implements and nothing else", () =>
    Effect.gen(function* () {
      const { tracker } = github();
      const adapter = yield* tracker;
      expect(supportOf(adapter)).toEqual({
        fields: ["title", "description", "definitionOfDone", "priority", "labels"],
        moves: ["open", "start", "done", "cancel", "propose", "draft"],
      });
      const { edit: _edit, propose: _propose, ...without } = adapter;
      expect(supportOf(without)).toEqual({
        fields: ["priority", "labels"],
        moves: ["open", "start", "done", "cancel", "draft"],
      });
    }),
  );

  it.live("a router answers for the adapter of the project's tracker", () =>
    Effect.gen(function* () {
      const github_ = yield* github().tracker;
      const bare: Adapter = defineAdapter({ ...github_, edit: undefined, setPriority: undefined });
      const {
        edit: _edit,
        setPriority: _priority,
        propose: _propose,
        draft: _draft,
        ...base
      } = github_;
      const router = routeByProject(
        { tasks: github_, github: github_, linear: defineAdapter(base) },
        Effect.succeed(setProjectTracker(DEFAULT_POLICY, "lin", "linear")),
      );
      expect(bare.edit).toBeUndefined();
      expect(yield* router.supports("lin")).toEqual({
        fields: ["labels"],
        moves: ["open", "start", "done", "cancel"],
      });
      expect((yield* router.supports("other")).fields).toContain("title");
      const refused = yield* Effect.flip(router.edit("lin#ENG-1", { title: "x" }));
      expect(refused.detail).toBe("the tracker of lin#ENG-1 does not support edit");
    }),
  );
});

describe("githubTracker writes", () => {
  it.live("edit rewrites the title and the body, keeping the definition of done", () =>
    Effect.gen(function* () {
      const { tracker, calls, options } = github();
      yield* Effect.flatMap(
        tracker,
        (t) => t.edit?.("beta#1", { title: "new", description: "Fresh." }) ?? Effect.void,
      );
      const edit = calls.findIndex((args) => args[0] === "issue" && args[1] === "edit");
      expect(calls[edit]).toEqual([
        "issue",
        "edit",
        "1",
        "-R",
        "o/r",
        "--title",
        "new",
        "--body-file",
        "-",
      ]);
      expect(options[edit]?.input).toBe("Fresh.\n\n## Definition of done\nIt works.");
    }),
  );

  it.live("an empty definition of done clears the section", () =>
    Effect.gen(function* () {
      const { tracker, options, calls } = github();
      yield* Effect.flatMap(
        tracker,
        (t) => t.edit?.("beta#1", { definitionOfDone: "" }) ?? Effect.void,
      );
      const edit = calls.findIndex((args) => args[0] === "issue" && args[1] === "edit");
      expect(options[edit]?.input).toBe("Body.");
    }),
  );

  it.live("priority swaps the priority label", () =>
    Effect.gen(function* () {
      const { tracker, calls } = github();
      yield* Effect.flatMap(tracker, (t) => t.setPriority?.("beta#1", 3) ?? Effect.void);
      expect(calls).toContainEqual([
        "issue",
        "edit",
        "1",
        "-R",
        "o/r",
        "--add-label",
        "priority:3",
        "--remove-label",
        "priority:1",
      ]);
    }),
  );

  it.live("propose labels an open issue", () =>
    Effect.gen(function* () {
      const { tracker, calls } = github();
      yield* Effect.flatMap(tracker, (t) => t.propose?.("beta#1") ?? Effect.void);
      expect(calls).toContainEqual([
        "issue",
        "edit",
        "1",
        "-R",
        "o/r",
        "--add-label",
        "status:proposed",
      ]);
    }),
  );
});

layer(ScratchStore.with(Tasks.layerAt), { excludeTestServices: true })(
  "TasksTracker writes",
  (it) => {
    it.effect("edit, priority and the holding statuses write the store", () =>
      Effect.gen(function* () {
        const result = yield* Effect.gen(function* () {
          const tracker = yield* TasksTracker;
          const id = yield* tracker.add({
            project: "demo",
            title: "a",
            description: "b",
            labels: [],
          });
          yield* (
            tracker.edit?.(id, { title: "renamed", definitionOfDone: "shipped" }) ?? Effect.void
          );
          yield* tracker.setPriority?.(id, 1) ?? Effect.void;
          yield* tracker.propose?.(id) ?? Effect.void;
          const proposed = yield* tracker.lookup(id);
          yield* tracker.draft?.(id) ?? Effect.void;
          const drafted = yield* tracker.lookup(id);
          return { proposed, drafted };
        });
        expect(
          Option.map(result.proposed, (item) => [item.title, item.priority, item.status]),
        ).toEqual(Option.some(["renamed", 1, "proposed"]));
        expect(Option.map(result.proposed, (item) => item.definitionOfDone)).toEqual(
          Option.some(Option.some("shipped")),
        );
        expect(Option.map(result.drafted, (item) => item.status)).toEqual(Option.some("draft"));
      }),
    );
  },
);
