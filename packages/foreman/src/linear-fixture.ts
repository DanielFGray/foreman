import { Effect, Layer } from "effect";
import { Linear, LinearError, type LinearRate } from "./linear.ts";
import { FAILURE_LINE } from "./dispatcher/fleet-state.ts";
import { linearTracker, type IssueNode, type WorkflowState } from "./linear-tracker.ts";

export const STATES: ReadonlyArray<WorkflowState> = [
  { id: "s-triage", name: "Triage", type: "triage" },
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-ready", name: "Ready", type: "unstarted" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-progress", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

/** An unstarted issue of project `p-1`, with `change` over it. */
export const linearIssue = (number: number, change: Partial<IssueNode> = {}): IssueNode => ({
  id: `uuid-${number}`,
  identifier: `ENG-${number}`,
  url: `https://linear.example/acme/issue/ENG-${number}`,
  title: `issue ${number}`,
  description: `Body of ${number}.\n\n## Definition of done\nIt works.`,
  priority: 3,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-02T00:00:00Z",
  completedAt: null,
  canceledAt: null,
  state: { type: "unstarted" },
  assignee: null,
  project: { id: "p-1" },
  parent: null,
  children: { nodes: [] },
  labels: { nodes: [] },
  inverseRelations: { nodes: [] },
  comments: { nodes: [] },
  ...change,
});

interface Call {
  readonly document: string;
  readonly variables: Record<string, unknown>;
}

/**
 * A fake Linear GraphQL endpoint over `issues`, the open list of team `ENG`,
 * project `Foreman`, served 100 a page. `closed` holds issues outside that
 * list, found by number, by id, by label and by closure time. Mutations change
 * the issue they name.
 */
export const fakeLinear = (
  options: {
    readonly issues?: ReadonlyArray<IssueNode>;
    readonly closed?: ReadonlyArray<IssueNode>;
    readonly states?: ReadonlyArray<WorkflowState>;
    readonly rate?: LinearRate;
  } = {},
) => {
  const calls: Array<Call> = [];
  const issues = new Map((options.issues ?? []).map((issue) => [issue.identifier, issue]));
  const closed = new Map((options.closed ?? []).map((issue) => [issue.identifier, issue]));
  const find = (identifier: unknown) =>
    issues.get(String(identifier)) ?? closed.get(String(identifier));
  const openPage = (after: unknown) => pageOf([...issues.values()].filter(isOpen), after);
  const answer = (document: string, variables: Record<string, unknown>): unknown => {
    if (document.includes("viewer {"))
      return {
        viewer: { id: "me" },
        teams: {
          nodes: [
            {
              id: "t-1",
              states: { nodes: options.states ?? STATES },
              labels: { nodes: [{ id: "l-size", name: "size:2" }] },
              projects: { nodes: [{ id: "p-1" }] },
            },
          ],
        },
        held: {
          nodes: [...issues.values(), ...closed.values()].filter((issue) =>
            (variables["held"] as ReadonlyArray<string>).includes(issue.id),
          ),
        },
        issues: openPage(undefined),
      };
    if (document.startsWith("\nquery($held"))
      return {
        held: {
          nodes: [...issues.values(), ...closed.values()].filter((issue) =>
            (variables["held"] as ReadonlyArray<string>).includes(issue.id),
          ),
        },
      };
    const all = [...issues.values(), ...closed.values()];
    if (document.includes("labels: { some:"))
      return {
        issues: pageOf(
          all.filter((issue) =>
            issue.labels.nodes.some((label) => label.name === variables["label"]),
          ),
          variables["after"],
        ),
      };
    if (document.includes("completedAt: { gte: $since }")) {
      const since = new Date(String(variables["since"]));
      return {
        issues: pageOf(
          all.filter(
            (issue) =>
              !isOpen(issue) &&
              [issue.completedAt, issue.canceledAt].some(
                (at) => at !== null && new Date(at) >= since,
              ),
          ),
          variables["after"],
        ),
      };
    }
    if (document.includes("after: $after")) return { issues: openPage(variables["after"]) };
    if (document.includes("number: { eq: $number }")) {
      const issue = find(`${String(variables["team"])}-${String(variables["number"])}`);
      return { issues: { nodes: issue === undefined ? [] : [issue] } };
    }
    if (document.includes("comments(last: 250)"))
      return {
        issue: {
          comments: {
            nodes: [
              { body: "second", createdAt: "2026-11-02T00:00:00Z", user: { name: "Ann" } },
              { body: "first", createdAt: "2026-11-01T00:00:00Z", user: null },
              {
                body: `${FAILURE_LINE}x`,
                createdAt: "2026-11-03T00:00:00Z",
                user: { name: "Bot" },
              },
              {
                body: `${FAILURE_LINE}x`,
                createdAt: "2026-11-04T00:00:00Z",
                user: { name: "Bot" },
              },
            ],
          },
        },
      };
    if (document.includes("issue(id: $id) {")) {
      const issue = find(variables["id"])!;
      return { issue: { state: issue.state, assignee: issue.assignee, labels: issue.labels } };
    }
    if (document.includes("issueUpdate")) {
      const issue = find(variables["id"])!;
      const input = variables["input"] as { stateId?: string; assigneeId?: string | null };
      const state = STATES.find((each) => each.id === input.stateId);
      const next: IssueNode = {
        ...issue,
        ...(state === undefined ? {} : { state: { type: state.type } }),
        ...("assigneeId" in input
          ? { assignee: input.assigneeId == null ? null : { id: input.assigneeId } }
          : {}),
      };
      issues.set(next.identifier, next);
      return { result: { success: true } };
    }
    if (document.includes("issueCreate"))
      return { result: { success: true, issue: { identifier: "ENG-500" } } };
    if (document.includes("issueLabelCreate"))
      return { result: { success: true, issueLabel: { id: "l-new" } } };
    if (document.includes("commentCreate") || document.includes("issueRelationCreate"))
      return { result: { success: true } };
    if (document.includes("projects(first: 1, filter"))
      return {
        teams: {
          nodes: [
            { states: { nodes: options.states ?? STATES }, projects: { nodes: [{ id: "p-1" }] } },
          ],
        },
      };
    throw new Error(`fake Linear has no answer for ${document}`);
  };
  const layer = Layer.succeed(
    Linear,
    Linear.of({
      graphql: (document, variables) =>
        Effect.suspend(() => {
          calls.push({ document, variables });
          return Effect.try({
            try: () => ({ data: answer(document, variables), rate: options.rate }),
            catch: (error) => new LinearError({ detail: String(error) }),
          });
        }),
    }),
  );
  const tracker = linearTracker(() => Effect.succeed({ team: "ENG", project: "Foreman" })).pipe(
    Effect.provide(layer),
  );
  return { calls, issues, layer, tracker };
};

const isOpen = (issue: IssueNode) =>
  issue.state.type !== "completed" && issue.state.type !== "canceled";

const pageOf = (all: ReadonlyArray<IssueNode>, after: unknown) => {
  const start = after === undefined ? 0 : Number(after);
  const nodes = all.slice(start, start + 100);
  const end = start + nodes.length;
  return { pageInfo: { hasNextPage: end < all.length, endCursor: `${end}` }, nodes };
};
