import { Effect, Layer } from "effect";
import { Gh, type GhOptions, type GhResult, Github } from "./github.ts";
import type { IssueNode } from "./github-tracker.ts";

/**
 * A `Github` over a `gh` that answers each call from `answer` and records its
 * arguments, and the options of each call in `options` at the same index.
 *
 * The layer is made anew for each fake, because Effect builds one layer value
 * once: a shared one would answer from the first `gh` a test provided.
 */
export const fakeGh = (answer: (args: ReadonlyArray<string>, options: GhOptions) => GhResult) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const options: Array<GhOptions> = [];
  const layer = Layer.effect(Github, Github.make).pipe(
    Layer.provide(
      Layer.succeed(
        Gh,
        Gh.of({
          exec: (args, given = {}) =>
            Effect.sync(() => {
              calls.push(args);
              options.push(given);
              return answer(args, given);
            }),
        }),
      ),
    ),
  );
  return { calls, options, layer };
};

/** An open issue, with `change` over it. */
export const githubIssue = (number: number, change: Partial<IssueNode> = {}): IssueNode => ({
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

export const ok = (stdout: string): GhResult => ({ exitCode: 0, stdout, stderr: "" });

/** One page of an issue query, as `gh api graphql` prints it. */
export const issuesPage = (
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

/**
 * A `gh` whose repository holds `issues`, answering the issue list queries
 * `pageSize` issues at a time: the open ones, or the closed ones updated at or
 * after the query's `since`, as GitHub filters them.
 */
export const fakeIssues = (issues: ReadonlyArray<IssueNode>, pageSize: number) =>
  fakeGh((args) => {
    const variable = (name: string) =>
      args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const query = variable("query") ?? "";
    const since = variable("since");
    const matching = query.includes("states: CLOSED, filterBy: { since: $since }")
      ? issues.filter(
          (issue) =>
            issue.state === "CLOSED" &&
            since !== undefined &&
            new Date(issue.updatedAt) >= new Date(since),
        )
      : issues.filter((issue) => issue.state === "OPEN");
    const start = Number(variable("after") ?? 0);
    const end = start + pageSize;
    return issuesPage(matching.slice(start, end), {
      hasNextPage: end < matching.length,
      endCursor: String(end),
    });
  });
