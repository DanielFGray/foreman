import { describe, expect, it, test } from "@effect/vitest";
import { Duration, Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import type { GhResult } from "./github.ts";
import { fakeGh } from "./github-fixture.ts";
import {
  checkoutRepos,
  githubTracker,
  itemOf,
  splitBody,
  type IssueNode,
} from "./github-tracker.ts";

import { TrackerError } from "./errors.ts";
import { failureInLog, FAILURE_CLEARED_LINE, FAILURE_LINE } from "./dispatcher/fleet-state.ts";
import { logText } from "./tracker.ts";

const node = (number: number, change: Partial<IssueNode> = {}): IssueNode => ({
  number,
  title: `issue ${number}`,
  body: `Body of ${number}.\n\n## Definition of done\nIt works.`,
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-02T00:00:00Z",
  closedAt: null,
  labels: { nodes: [] },
  assignees: { nodes: [] },
  parent: null,
  subIssuesSummary: { total: 0 },
  issueType: null,
  blockedBy: { nodes: [] },
  comments: { nodes: [] },
  ...change,
});

test("an issue's closure time is read only while it is closed", () => {
  const closedAt = "2026-11-03T00:00:00Z";
  const closed = itemOf("p", "o/r", node(1, { state: "CLOSED", closedAt }));
  expect(closed.closedAt).toEqual(Option.some(new Date(closedAt)));
  expect(itemOf("p", "o/r", node(1, { closedAt })).closedAt).toEqual(Option.none());
});

const ok = (stdout: string): GhResult => ({ exitCode: 0, stdout, stderr: "" });

const snapshot = (
  nodes: ReadonlyArray<IssueNode>,
  pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null } = {
    hasNextPage: false,
    endCursor: null,
  },
) =>
  ok(
    JSON.stringify({
      data: {
        repository: { issues: { pageInfo, nodes } },
        rateLimit: { remaining: 4000, limit: 5000, resetAt: "2026-11-03T00:00:00Z" },
      },
    }),
  );

const rest = (body: unknown) => ok(`HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(body)}`);

/**
 * A GitHub with issues 1 to 3 in repo `o/r` of project `beta`. Issue 3 is
 * blocked by issue 2. The REST read of issue 1 shows the claim only after
 * `lag` reads following the write.
 */
const github = (options: { readonly lag?: number; readonly failRead?: boolean } = {}) => {
  let written = false;
  let readsAfterWrite = 0;
  const gh = fakeGh((args) => {
    if (args[1] === "graphql")
      return options.failRead
        ? { exitCode: 1, stdout: "", stderr: "error connecting to api.github.com" }
        : snapshot([
            node(1),
            node(2, { labels: { nodes: [{ name: "status:in_progress" }, { name: "size:2" }] } }),
            node(3, {
              blockedBy: {
                nodes: [{ number: 2, state: "OPEN", repository: { nameWithOwner: "o/r" } }],
              },
            }),
          ]);
    if (args.includes("user")) return rest({ login: "me" });
    if (args.includes("repos/o/r/issues/1")) {
      if (written) readsAfterWrite += 1;
      const shows = written && readsAfterWrite > (options.lag ?? 0);
      return rest({
        state: "open",
        labels: shows ? [{ name: "status:in_progress" }] : [],
        assignees: shows ? [{ login: "me" }] : [],
      });
    }
    if (args[0] === "issue" && args[1] === "edit") written = true;
    return ok("");
  });
  const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
  return { calls: gh.calls, tracker };
};

const closedScheduleGithub = () => {
  const calls: Array<ReadonlyArray<string>> = [];
  const gh = fakeGh((args) => {
    calls.push(args);
    if (args[1] !== "graphql") return ok("");
    return snapshot([
      node(9, {
        state: "CLOSED",
        stateReason: "COMPLETED",
        labels: { nodes: [{ name: "schedule:retro" }] },
      }),
    ]);
  });
  const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
  return { calls, tracker };
};

const paginatedScheduleGithub = () => {
  const gh = fakeGh((args) => {
    if (args[1] !== "graphql") return ok("");
    return args.includes("after=next")
      ? snapshot([node(10, { state: "CLOSED", labels: { nodes: [{ name: "schedule:retro" }] } })])
      : snapshot([node(9, { labels: { nodes: [{ name: "schedule:retro" }] } })], {
          hasNextPage: true,
          endCursor: "next",
        });
  });
  const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
  return { calls: gh.calls, tracker };
};

const graphqlCalls = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((args) => args[1] === "graphql").length;

describe("githubTracker logs", () => {
  const comment = (login: string | null, body: string) => ({
    author: login === null ? null : { login },
    body,
    createdAt: "2026-11-01T00:00:00Z",
  });
  const comments = [
    comment("bot", `${FAILURE_LINE}open failed`),
    comment("bot", `${FAILURE_LINE}open failed`),
    comment("ann", "the cause is still there"),
  ];

  it.live("recentLogs reads an issue's latest comments from the snapshot, with no call", () =>
    Effect.gen(function* () {
      const gh = fakeGh((args) =>
        args[1] === "graphql" ? snapshot([node(1, { comments: { nodes: comments } })]) : ok(""),
      );
      const logs = yield* Effect.gen(function* () {
        const t = yield* githubTracker(() => Effect.succeed("o/r"));
        yield* t.refresh("beta");
        const before = gh.calls.length;
        const logs = yield* t.recentLogs("beta#1");
        // An issue outside the snapshot has no recent log, and costs no call either.
        expect(yield* t.recentLogs("beta#7")).toEqual([]);
        expect(gh.calls.length).toBe(before);
        return logs;
      }).pipe(Effect.provide(gh.layer));
      expect(failureInLog(logs)).toEqual({ detail: "open failed", count: 2, tries: 2 });
      expect(logText(logs[2]!)).toBe("ann: the cause is still there");
      expect(failureInLog([...logs, { message: FAILURE_CLEARED_LINE }])).toBeUndefined();
    }),
  );

  it.live("logs reads the whole log, past the comments the snapshot holds", () =>
    Effect.gen(function* () {
      const all = Array.from({ length: 12 }, (_, at) => comment("ann", `note ${at}`));
      const gh = fakeGh((args) =>
        args[0] === "issue" && args[1] === "view"
          ? ok(JSON.stringify({ comments: all }))
          : args[1] === "graphql"
            ? snapshot([node(1, { comments: { nodes: all.slice(-10) } })])
            : ok(""),
      );
      const logs = yield* Effect.gen(function* () {
        const t = yield* githubTracker(() => Effect.succeed("o/r"));
        yield* t.refresh("beta");
        return yield* t.logs("beta#1");
      }).pipe(Effect.provide(gh.layer));
      expect(gh.calls.filter((args) => args[1] === "view")).toHaveLength(1);
      expect(logs.map((entry) => entry.message)).toEqual(all.map((entry) => entry.body));
      expect(logText(logs[0]!)).toBe("ann: note 0");
    }),
  );
});

describe("githubTracker blocks", () => {
  const answerIds = (args: ReadonlyArray<string>) => {
    const number = args.find((arg) => arg.startsWith("number="))?.slice(7);
    return ok(JSON.stringify({ data: { repository: { issue: { id: `node-${number}` } } } }));
  };

  it.live("addBlockedBy names the waiting issue and its blocker by node id", () =>
    Effect.gen(function* () {
      const gh = fakeGh((args) =>
        args.some((arg) => arg.includes("addBlockedBy"))
          ? ok(JSON.stringify({ data: { addBlockedBy: { clientMutationId: null } } }))
          : args.some((arg) => arg.includes("issue(number: $number) { id }"))
            ? answerIds(args)
            : snapshot([node(1), node(2)]),
      );
      const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
      yield* Effect.flatMap(tracker, (t) => t.blocks("beta#1", "beta#2"));
      const mutation = gh.calls.find((args) => args.some((arg) => arg.includes("addBlockedBy")))!;
      expect(mutation).toContain("issue=node-2");
      expect(mutation).toContain("blocker=node-1");
    }),
  );

  it.live("an edge the snapshot already shows is not written again", () =>
    Effect.gen(function* () {
      const gh = fakeGh(() =>
        snapshot([
          node(1),
          node(3, {
            blockedBy: {
              nodes: [{ number: 2, state: "OPEN", repository: { nameWithOwner: "o/r" } }],
            },
          }),
        ]),
      );
      const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
      yield* Effect.flatMap(tracker, (t) => t.blocks("beta#2", "beta#3"));
      expect(gh.calls.some((args) => args.some((arg) => arg.includes("addBlockedBy")))).toBe(false);
    }),
  );

  it.live("a blocker in another repo is an outside edge that carries its state", () =>
    Effect.gen(function* () {
      const gh = fakeGh(() =>
        snapshot([
          node(3, {
            blockedBy: {
              nodes: [
                { number: 9, state: "OPEN", repository: { nameWithOwner: "x/y" } },
                { number: 10, state: "CLOSED", repository: { nameWithOwner: "x/y" } },
              ],
            },
          }),
        ]),
      );
      const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
      const edges = yield* Effect.flatMap(tracker, (t) => t.dependencies("beta"));
      expect(edges).toEqual([
        { item: "beta#3", dependsOn: "x/y#9", outside: { status: "open", project: "x/y" } },
        { item: "beta#3", dependsOn: "x/y#10", outside: { status: "done", project: "x/y" } },
      ]);
    }),
  );

  it.live("a task that is not a GitHub issue is refused before any write", () =>
    Effect.gen(function* () {
      const gh = fakeGh(() => snapshot([node(1)]));
      const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(Effect.provide(gh.layer));
      const exit = yield* Effect.exit(Effect.flatMap(tracker, (t) => t.blocks("ts-1", "beta#1")));
      expect(exit._tag).toBe("Failure");
      expect(gh.calls).toEqual([]);
    }),
  );
});

describe("githubTracker reads", () => {
  it.live("labeled reads include closed issues", () =>
    Effect.gen(function* () {
      const { calls, tracker } = closedScheduleGithub();
      const found = yield* Effect.gen(function* () {
        const t = yield* tracker;
        return yield* t.labeled("beta", "schedule:retro");
      });
      expect(found.map((issue) => [issue.id, issue.status])).toEqual([["beta#9", "done"]]);
      expect(calls.some((args) => args.some((arg) => arg.includes("states: [OPEN, CLOSED]")))).toBe(
        true,
      );
    }),
  );

  it.live("labeled reads every page", () =>
    Effect.gen(function* () {
      const { calls, tracker } = paginatedScheduleGithub();
      const found = yield* Effect.gen(function* () {
        const t = yield* tracker;
        return yield* t.labeled("beta", "schedule:retro");
      });
      expect(found.map((issue) => issue.id)).toEqual(["beta#9", "beta#10"]);
      expect(graphqlCalls(calls)).toBe(2);
    }),
  );

  it.live("ready answers the open, unassigned, unblocked tasks of one read", () =>
    Effect.gen(function* () {
      const { calls, tracker } = github();
      const { ready, item } = yield* Effect.gen(function* () {
        const t = yield* tracker;
        yield* t.refresh("beta");
        const ready = yield* t.ready("beta");
        const item = yield* t.lookup("beta#2");
        return { ready, item };
      });
      expect(ready.map((each) => each.id)).toEqual(["beta#1"]);
      expect(Option.map(item, (each) => [each.status, each.labels])).toEqual(
        Option.some(["in_progress", ["size:2"]]),
      );
      expect(graphqlCalls(calls)).toBe(1);
    }),
  );

  it.live("an issue's page comes from the project's read", () =>
    Effect.gen(function* () {
      const { calls, tracker } = github();
      const url = yield* Effect.gen(function* () {
        const t = yield* tracker;
        yield* t.refresh("beta");
        return yield* t.url("beta#2");
      });
      expect(url).toEqual(Option.some("https://github.com/o/r/issues/2"));
      expect(graphqlCalls(calls)).toBe(1);
    }),
  );

  it.live("a failed read fails every read until the next refresh", () =>
    Effect.gen(function* () {
      const { calls, tracker } = github({ failRead: true });
      const exits = yield* Effect.gen(function* () {
        const t = yield* tracker;
        const refreshed = yield* Effect.exit(t.refresh("beta"));
        const ready = yield* Effect.exit(t.ready("beta"));
        return [refreshed._tag, ready._tag];
      });
      expect(exits).toEqual(["Failure", "Failure"]);
      expect(graphqlCalls(calls)).toBe(1);
    }),
  );
});

describe("githubTracker.add", () => {
  it.live("files an open issue with its labels", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(
        Effect.provide(
          fakeGh((args) => {
            calls.push(args);
            if (args[0] === "issue" && args[1] === "create") {
              return ok("https://github.com/o/r/issues/9\n");
            }
            return ok("");
          }).layer,
        ),
      );
      const id = yield* Effect.flatMap(tracker, (t) =>
        t.add({
          project: "beta",
          title: "new",
          description: "body",
          labels: ["size:2"],
        }),
      );
      expect(id).toBe("beta#9");
      const create = calls.find((args) => args[0] === "issue" && args[1] === "create");
      expect(create).toEqual([
        "issue",
        "create",
        "-R",
        "o/r",
        "--title",
        "new",
        "--body-file",
        "-",
        "--label",
        "size:2",
      ]);
    }),
  );

  it.live("files a proposed issue with a status:proposed label", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const tracker = githubTracker(() => Effect.succeed("o/r")).pipe(
        Effect.provide(
          fakeGh((args) => {
            calls.push(args);
            if (args[0] === "issue" && args[1] === "create") {
              return ok("https://github.com/o/r/issues/10\n");
            }
            return ok("");
          }).layer,
        ),
      );
      yield* Effect.flatMap(tracker, (t) =>
        t.add({
          project: "beta",
          title: "idea",
          description: "body",
          labels: [],
          status: "proposed",
        }),
      );
      const create = calls.find((args) => args[0] === "issue" && args[1] === "create");
      expect(create).toContain("status:proposed");
    }),
  );
});

describe("githubTracker.claim", () => {
  it.live("re-reads until the claim shows", () =>
    Effect.gen(function* () {
      const { calls, tracker } = github({ lag: 2 });
      yield* Effect.gen(function* () {
        const t = yield* tracker;
        const fiber = yield* Effect.forkChild(t.claim("beta#1"));
        yield* TestClock.adjust(Duration.seconds(5));
        yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()));
      const edit = calls.find((args) => args[0] === "issue" && args[1] === "edit");
      expect(edit).toEqual([
        "issue",
        "edit",
        "1",
        "-R",
        "o/r",
        "--add-label",
        "status:in_progress",
        "--add-assignee",
        "@me",
      ]);
      // One read before the write, then three until the claim shows.
      expect(calls.filter((args) => args.includes("repos/o/r/issues/1"))).toHaveLength(4);
    }),
  );

  it.live("fails after 30 seconds when the claim never shows", () =>
    Effect.gen(function* () {
      const { tracker } = github({ lag: Number.POSITIVE_INFINITY });
      const error = yield* Effect.gen(function* () {
        const t = yield* tracker;
        const fiber = yield* Effect.forkChild(Effect.flip(t.claim("beta#1")));
        yield* TestClock.adjust(Duration.seconds(31));
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()));
      expect(error).toBeInstanceOf(TrackerError);
      expect(error.detail).toContain("30 seconds");
    }),
  );
});

describe("splitBody", () => {
  test("takes the definition of done out of the description", () => {
    expect(splitBody("Intro.\n\n## Definition of done\nTests pass.\n\n## Notes\nMore.")).toEqual({
      description: "Intro.\n\n## Notes\nMore.",
      definitionOfDone: "Tests pass.",
    });
  });
});

describe("checkoutRepos", () => {
  it.live("repoAt reads a checkout's repo once, and never reads the registry", () =>
    Effect.gen(function* () {
      const calls: Array<string | undefined> = [];
      const repos = yield* Effect.gen(function* () {
        // Any read of the policy would resolve the project set on every reading.
        const { repoAt } = yield* checkoutRepos(
          Effect.die("repoAt read the policy") as Effect.Effect<never>,
        );
        return [yield* repoAt("/a"), yield* repoAt("/a"), yield* repoAt("/b")];
      }).pipe(
        Effect.provide(
          fakeGh((_args, options) => {
            calls.push(options.cwd);
            return ok(`o/${options.cwd?.slice(1)}\n`);
          }).layer,
        ),
      );
      expect(repos).toEqual(["o/a", "o/a", "o/b"]);
      expect(calls).toEqual(["/a", "/b"]);
    }),
  );
});
