import { describe, expect, it, test } from "@effect/vitest";
import { spendsAccount, spendsName, type Spends } from "./account.ts";
import type { Active, FleetState, Held, Provider } from "./dispatcher/index.ts";
import type { Usage } from "./quota.ts";
import type { Worker, WorkerState } from "./fleet.ts";
import { type Item, type TaskStatus } from "./records.ts";
import { authoredBy, reviewedBy } from "./lap.ts";
import { authoredOn, charged, reviewRun, withRuns } from "./task-fixture.ts";
import {
  actionsFor,
  decisionKind,
  pullRequestView,
  queueRow,
  rowsForView,
  staleReview,
} from "./view.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { type AgentNode } from "./pipeline.ts";
import {
  publishedOf,
  publishedQueue,
  publishedRow,
  taskRowOf,
  statusOf,
  writePublished,
} from "./published.ts";
import { Published, type DispatcherStatus } from "./published-schema.ts";
import { BunServices } from "@effect/platform-bun";
import { DateTime, Effect, FileSystem, Option, Schema as S } from "effect";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";

const task = (id: string, status: TaskStatus, labels: ReadonlyArray<string>): Item => ({
  id,
  title: `task ${id}`,
  status,
  project: "fibrae",
  type: "task",
  priority: 1,
  labels,
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(),
  closedAt: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
});

const ready = (id: string, labels: ReadonlyArray<string> = [], description = ""): Item => ({
  id,
  title: `task ${id}`,
  priority: 2,
  project: "amux",
  labels,
  description,
  parent: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  lastActivityAt: new Date(0),
  closedAt: Option.none(),
  definitionOfDone: Option.none(),
  type: "task",
  status: "open",
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
});

const worker = (task: string, state: WorkerState): Worker => ({
  task,
  repository: "/checkout/amux",
  directory: `/tmp/${task}`,
  worktree: `/tmp/wt-${task}`,
  state,
  since: undefined,
  owner: "foreman",
  roles: new Map([["author", { state, since: undefined }]]),
});

const active = (item: Item, on: Worker | undefined): Active => ({
  task: item,
  worker: on,
  kind: reviewedBy(item) ?? authoredBy(item),
});

const held = (project: string, reason: Held["reason"], detail: string): Held => ({
  project,
  reason,
  detail,
});

/** The reading of the account `spends` names, as the tick folds it for the view. */
const provider = (
  spends: Spends,
  usage: Omit<Usage, "account">,
  rungs: ReadonlyArray<string> = [],
  unreadable: string | undefined = undefined,
  reviewers: ReadonlyArray<string> = [],
): Provider => ({
  account: spendsName(spends),
  spends,
  ...usage,
  rungs,
  reviewers,
  unreadable,
  onBreak: undefined,
  holds: [],
});

const GO = spendsAccount({ vendor: "opencode", login: "go" });
const OPENAI = spendsAccount({ vendor: "openai", login: "subscription" });

// A real description is several paragraphs, and the pane wraps and scrolls
// rather than truncating, so the assertion is that every line survives.
const LONG_DESCRIPTION = [
  "Carry description through Item and render it whole.",
  "",
  "The pane wraps and scrolls, so nothing here is cut to fit a width the",
  "renderer cannot know.",
].join("\n");

const state: FleetState = {
  projects: [],
  steps: new Map(),
  repos: new Map(),
  urls: new Map(),
  pullRequests: new Map(),
  merging: new Set(),
  landingHolds: new Map(),
  targetRed: new Map(),
  forgeStalled: new Map(),
  providers: [],
  orphans: [],
  workers: [],
  queue: [ready("ts-q1", [], LONG_DESCRIPTION), { ...ready("ts-q2"), charges: [charged("pro")] }],
  yours: [{ ...ready("ts-y1"), parked: "needs a decision" }],
  working: [
    active(
      authoredOn({ ...task("ts-w1", "in_progress", []), charges: [charged("flash")] }, "flash"),
      worker("ts-w1", "working"),
    ),
  ],
  review: [
    active(
      withRuns(authoredOn(task("ts-r1", "in_progress", []), "flash", true), [reviewRun("pro")]),
      worker("ts-r1", "working"),
    ),
  ],
  landed: [task("ts-l1", "done", [])],
  epics: [],
  decisions: [active(authoredOn(task("ts-d1", "in_progress", []), "flash"), undefined)],
  committed: new Set<string>(),
  resumable: new Set<string>(),
  unreviewed: [
    {
      project: "pty",
      branch: "foreman/ts-u1",
      task: "ts-u1",
      title: "unread commits",
      status: "done",
      activity: new Date(),
    },
  ],
  stale: [
    {
      project: "fibrae",
      branch: "foreman/ts-s1",
      task: withRuns(
        authoredOn(
          { ...task("ts-s1", "in_progress", []), charges: [charged("flash")] },
          "flash",
          true,
        ),
        [reviewRun("pro")],
      ),
      paths: ["src/old.ts", "src/gone.ts"],
      modifyDelete: true,
    },
  ],
  held: [held("fibrae", "dirty", "uncommitted changes to tracked files")],
  policy: DEFAULT_POLICY,
  policyError: undefined,
  pipelines: new Map(),
  placed: [],
  observedAt: undefined,
  availableMemory: undefined,
  power: undefined,
  idle: undefined,
};

const row = (view: Parameters<typeof rowsForView>[0], key: string) => {
  const found = rowsForView(view, state).find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no ${key} in ${view}`);
  return found;
};

describe("decisionKind", () => {
  test("names the kind from the runs and status, and a failure over any of them", () => {
    expect(decisionKind(authoredOn(task("ts-1", "in_progress", []), "flash"))).toBe(
      "author vanished",
    );
    expect(
      decisionKind(
        withRuns(authoredOn(task("ts-1", "in_progress", []), "flash", true), [reviewRun("pro")]),
      ),
    ).toBe("reviewer vanished");
    expect(decisionKind(authoredOn(task("ts-1", "done", []), "flash"))).toBe("orphaned workspace");
    // A failed spawn leaves the by-* label on a task that is back in the
    // queue, which is the same shape as an author that vanished.
    expect(
      decisionKind(authoredOn(task("ts-1", "open", []), "flash"), {
        _tag: "DispatchFailed",
        detail: "no worktree",
      }),
    ).toBe("dispatch failed");
  });
});

describe("a decision row", () => {
  test("names the task, how long it has been idle, and commits only when there are some", () => {
    const claimed = {
      ...authoredOn(task("ts-h1", "in_progress", []), "flash"),
      lastActivityAt: new Date("2026-11-18T09:00:00Z"),
    };
    const reading = (committed: ReadonlySet<string>) => ({
      ...state,
      observedAt: DateTime.makeUnsafe(new Date("2026-11-22T12:00:00Z")),
      committed,
      decisions: [active(claimed, undefined)],
    });
    const found = (committed: ReadonlySet<string>) =>
      rowsForView("attention", reading(committed)).find((each) => each.key === "ts-h1");
    expect(found(new Set())).toMatchObject({
      label: "author vanished  task ts-h1",
      detail: "flash · idle 4d",
    });
    expect(found(new Set(["ts-h1"]))?.detail).toBe("flash · idle 4d · has commits");
  });
});

describe("a claim made outside foreman", () => {
  test("is working, says so, and says how long it has been idle", () => {
    const claimed = {
      ...task("ts-h2", "in_progress", []),
      lastActivityAt: new Date("2026-11-22T07:00:00Z"),
    };
    const reading = {
      ...state,
      observedAt: DateTime.makeUnsafe(new Date("2026-11-22T12:00:00Z")),
      working: [active(claimed, undefined)],
    };
    expect(rowsForView("working", reading).find((each) => each.key === "ts-h2")).toMatchObject({
      label: "outside foreman  task ts-h2",
      detail: "idle 5h",
    });
  });
});

describe("a task whose landing is held", () => {
  test("names the hold on its row, on one line and cut short", () => {
    const claimed = { ...task("ts-r1", "in_progress", []), lastActivityAt: new Date() };
    const reading = (why: string) => ({
      ...state,
      review: [active(claimed, undefined)],
      landingHolds: new Map([["ts-r1", why]]),
    });
    const detail = (why: string) =>
      rowsForView("review", reading(why)).find((each) => each.key === "ts-r1")?.detail;

    expect(detail("error: untracked files\n\tfoo.gd.uid\nAborting")).toContain(
      "landing held: error: untracked files foo.gd.uid Aborting",
    );
    for (const reason of [
      "Unable to create .git/index.lock: File exists",
      "uncommitted changes to docs/design.md",
    ]) {
      const held = rowsForView("attention", reading(reason)).find((row) => row.key === claimed.id);
      expect(held?.detail).toContain(`landing held: ${reason}`);
      expect(held?.column).toBe("review");
    }
    expect(detail("x".repeat(500))?.length).toBeLessThan(300);
  });
});

describe("a task parked for the operator", () => {
  test("says why on its row: the first paragraph of the park, on one line", () => {
    const reading = (parked: string): FleetState => ({
      ...state,
      yours: [{ ...ready("ts-p1"), parked }],
    });
    const detail = (parked: string) =>
      rowsForView("attention", reading(parked)).find((row) => row.key === "ts-p1")?.detail;

    expect(
      detail(
        "blocked (decision) at review: Parked on the export question.\nIt unblocks when it closes.\n\nBlocking finding\n1. The start is a cross-site GET.",
      ),
    ).toBe(
      "blocked (decision) at review: Parked on the export question. It unblocks when it closes.",
    );
    expect(detail("x".repeat(500))?.length).toBeLessThan(300);
  });
});

describe("a project whose landing target is red on its own", () => {
  test("has its own attention row, with the failure on it and no action", () => {
    const reading: FleetState = {
      ...state,
      targetRed: new Map([["foreman", "src/heavy-queue.test.ts(55,24): error TS2769"]]),
    };
    const row = rowsForView("attention", reading).find((each) => each.key === "foreman");
    expect(row).toMatchObject({ column: "target", label: "target red", project: "foreman" });
    expect(row?.detail).toContain("error TS2769");
    expect(actionsFor("target", row)).toEqual([]);
    const published = publishedOf(reading, Option.some(statusOf(reading))).rows.find(
      (each) => each.view === "attention" && each.key === "foreman",
    );
    expect(published?.detail).toContain("error TS2769");
  });
});

describe("a project whose last push to its forge failed", () => {
  test("has its own attention row, with the reason on it and no action", () => {
    const reading: FleetState = {
      ...state,
      forgeStalled: new Map([["foreman", "forge is on a public host"]]),
    };
    const row = rowsForView("attention", reading).find((each) => each.key === "forge foreman");
    expect(row).toMatchObject({ column: "target", label: "forge behind", project: "foreman" });
    expect(row?.detail).toContain("forge is on a public host");
    expect(actionsFor("target", row)).toEqual([]);
  });
});

describe("an agent waiting on a person", () => {
  test("shows the ask's kind and message on its attention row and in the published reading", () => {
    const blocked: Worker = {
      ...worker("ts-b1", "blocked"),
      roles: new Map([
        [
          "author",
          {
            state: "blocked",
            since: undefined,
            report: {
              app: "opencode",
              kind: "permission",
              title: "Fix the parser",
              message: "Run bash: bun test",
              progress: undefined,
            },
          },
        ],
      ]),
    };
    const reading: FleetState = {
      ...state,
      working: [active(authoredOn(task("ts-b1", "in_progress", []), "flash"), blocked)],
    };
    const row = rowsForView("attention", reading).find((each) => each.key === "ts-b1");
    expect(row?.label.startsWith("blocked  ")).toBe(true);
    expect(row?.detail).toContain("permission: Run bash: bun test");
    expect(row?.column).toBe("working");
    const published = publishedOf(reading, Option.some(statusOf(reading))).rows.find(
      (each) => each.view === "attention" && each.key === "ts-b1",
    );
    expect(published?.detail).toContain("permission: Run bash: bun test");
  });

  test("is not in attention while it works", () => {
    expect(rowsForView("attention", state).some((row) => row.key === "ts-w1")).toBe(false);
  });
});

describe("staleReview", () => {
  test("is an open review run on an open task with nobody behind it", () => {
    const runs = [reviewRun("pro")];
    expect(staleReview({ runs, status: "open" }, undefined)).toBe(true);
    expect(staleReview({ runs, status: "open" }, worker("ts-1", "settled"))).toBe(true);
    expect(staleReview({ runs, status: "open" }, worker("ts-1", "gone"))).toBe(true);
    // A live review is not stale, and neither is a task with no open review run.
    expect(staleReview({ runs, status: "open" }, worker("ts-1", "working"))).toBe(false);
    expect(staleReview({ runs, status: "in_progress" }, undefined)).toBe(false);
    expect(staleReview({ runs: [], status: "open" }, undefined)).toBe(false);
  });
});

describe("views", () => {
  test("orders attention by urgency, and keeps each row's own column", () => {
    const rows = rowsForView("attention", state);
    expect(rows.map((each) => each.column)).toEqual([
      "decisions",
      "yours",
      "stale",
      "unreviewed",
      "held",
    ]);
  });

  // An overtaken branch under review is about to cost a review that could
  // never land, which is why it outranks an unreviewed one — and the cause
  // goes on the row's own second line, named so the two problems are told
  // apart.
  test("a stale row names its branch and the cause on the second line", () => {
    expect(row("attention", "foreman/ts-s1").label).toBe("stale");
    expect(row("attention", "foreman/ts-s1").detail).toBe(
      "cannot land: trunk deleted src/old.ts, src/gone.ts",
    );
    expect(row("attention", "foreman/ts-s1").task?.status).toBe("in_progress");
  });

  // The reason is why the row exists. On its own line it survives a narrow
  // pane, which is the whole reason rows may be more than one line.
  test("puts what a row raises on its second line", () => {
    expect(row("attention", "fibrae").detail).toBe("uncommitted changes to tracked files");
    expect(row("attention", "ts-d1").detail).toBe("flash");
    expect(row("attention", "foreman/ts-u1").detail).toBe("unread commits");
    // Ordinary work needs no second line: its label already says everything
    // one line can hold.
    expect(row("queue", "ts-q1").detail).toBeUndefined();
  });
});

describe("actionsFor", () => {
  test("landed history takes no action at all", () => {
    expect(actionsFor("landed", row("landed", "ts-l1"))).toEqual([]);
  });

  test("a rung can only be lowered where one was written", () => {
    expect(actionsFor("queue", row("queue", "ts-q2"))).toContain("descend");
    expect(actionsFor("queue", row("queue", "ts-q1"))).not.toContain("descend");
  });

  // Onboarding salvages uncommitted work, so a hold that is not uncommitted
  // work has nothing for it: the top-rung run would be spent discovering
  // there is nothing there.
  test("offers onboarding only for a hold that is uncommitted work", () => {
    expect(actionsFor("held", row("attention", "fibrae"))).toEqual(["onboard"]);
    const clean = {
      ...state,
      held: [held("amux", "noBranch", "no checked-out branch (detached HEAD)")],
    };
    const stuck = rowsForView("attention", clean).find((each) => each.key === "amux");
    expect(actionsFor("held", stuck)).toEqual([]);
  });

  // A vanished author can be handed back; an orphaned workspace has no claim
  // to undo, so releasing it would reopen a task somebody finished.
  test("allows only the answers each decision has", () => {
    expect(actionsFor("decisions", row("attention", "ts-d1"))).toEqual([
      "retry",
      "intervene",
      "release",
    ]);
    const orphan = {
      ...state,
      decisions: [
        active(authoredOn(task("ts-o1", "done", []), "flash"), worker("ts-o1", "settled")),
      ],
    };
    const left = rowsForView("attention", orphan).find((each) => each.key === "ts-o1");
    // Nothing to intervene in either: the task is finished, and the workspace
    // behind it is residue rather than an attempt to resume.
    expect(actionsFor("decisions", left)).toEqual(["close"]);
    // A task whose last exit the drawing lost has no place to be retried at.
    const lost = {
      ...state,
      decisions: [
        {
          ...active(authoredOn(task("ts-g1", "in_progress", []), "flash"), undefined),
          cause: { _tag: "ExitGone" as const, detail: "author no longer has the exit done" },
        },
      ],
    };
    const gone = rowsForView("attention", lost).find((each) => each.key === "ts-g1");
    expect(gone?.label).toBe("exit gone  task ts-g1");
    expect(actionsFor("decisions", gone)).toEqual(["release", "intervene"]);
  });

  // A task parked at the operator leaves by them writing the decision into it,
  // never by one key that would hand the next agent the same question.
  test("gives the operator's own column no answer key", () => {
    expect(actionsFor("yours", row("attention", "ts-y1"))).not.toContain("release");
    expect(actionsFor("yours", row("attention", "ts-y1"))).toContain("descend");
  });

  test("only offers focus where there is a worker to focus", () => {
    expect(actionsFor("working", row("working", "ts-w1"))).toContain("focus");
    const gone = {
      ...state,
      working: [active(authoredOn(task("ts-w2", "in_progress", []), "flash"), undefined)],
    };
    const alone = rowsForView("working", gone).find((each) => each.key === "ts-w2");
    expect(actionsFor("working", alone)).not.toContain("focus");
  });

  test("offers preview only for a task with a worktree in a project that keeps the script", () => {
    const fibrae = {
      name: "fibrae",
      directory: "/build/fibrae",
      verify: undefined,
      removing: false,
    };
    const served = { ...state, projects: [{ ...fibrae, preview: "./scripts/preview" }] };
    const inWorktree = rowsForView("working", served).find((each) => each.key === "ts-w1");
    expect(actionsFor("working", inWorktree)).toContain("preview");
    expect(inWorktree?.preview).toBe("./scripts/preview");

    const noScript = { ...state, projects: [{ ...fibrae, preview: undefined }] };
    const unserved = rowsForView("working", noScript).find((each) => each.key === "ts-w1");
    expect(actionsFor("working", unserved)).not.toContain("preview");

    const inCheckout = {
      ...served,
      working: [
        active(authoredOn(task("ts-w1", "in_progress", []), "flash"), {
          ...worker("ts-w1", "working"),
          worktree: undefined,
        }),
      ],
    };
    const checkoutRow = rowsForView("working", inCheckout).find((each) => each.key === "ts-w1");
    expect(actionsFor("working", checkoutRow)).not.toContain("preview");
  });

  test("offers kill only for a live worker", () => {
    expect(actionsFor("working", row("working", "ts-w1"))).toContain("kill");
    const blocked = {
      ...row("working", "ts-w1"),
      worker: worker("ts-w2", "blocked"),
    };
    expect(actionsFor("review", blocked)).toContain("kill");
    const settled = {
      ...state,
      working: [
        active(authoredOn(task("ts-w2", "in_progress", []), "flash"), worker("ts-w2", "settled")),
      ],
    };
    const alone = rowsForView("working", settled).find((each) => each.key === "ts-w2");
    expect(actionsFor("working", alone)).not.toContain("kill");
  });

  // A hand-started agent is the coordinator's: the row may show its pane, but
  // no answer that ends, restarts or releases the claim.
  test("a hand-started worker's row offers the look at its pane and nothing else", () => {
    const byHand = {
      ...row("working", "ts-w1"),
      worker: { ...worker("ts-w1", "working"), owner: "hand" as const },
    };
    expect(actionsFor("working", byHand)).toEqual(["focus"]);
    expect(actionsFor("decisions", byHand)).toEqual(["takeOver"]);
  });

  // A stale row's answers are the corrections and the release that sends the
  // work back to the queue instead of paying for a review that cannot land.
  // No focus or takeover: the row carries the task, not a worker.
  test("a stale row can be released, descended or intervened on, but not focused", () => {
    expect(actionsFor("stale", row("attention", "foreman/ts-s1"))).toEqual([
      "intervene",
      "descend",
      "release",
    ]);
  });
});

describe("quota view and accounts", () => {
  const spent: Omit<Usage, "account"> = {
    plan: undefined,
    allowances: [
      { window: "rolling", usedPercent: 0, resetsAt: new Date(Date.now() + 3_600_000) },
      { window: "monthly", usedPercent: 100, resetsAt: new Date(Date.now() + 2 * 86_400_000) },
    ],
  };
  const spare: Omit<Usage, "account"> = {
    plan: "plus",
    allowances: [{ window: "primary (1w)", usedPercent: 29, resetsAt: undefined }],
  };
  const withQuota: FleetState = {
    ...state,
    providers: [provider(GO, spent, ["pro", "sonnet"]), provider(OPENAI, spare, ["plus"])],
  };

  test("a spent account is the last thing in attention", () => {
    // Every other row there is something a person can act on. This one is a
    // wait, so it goes under them rather than above the work.
    const rows = rowsForView("attention", withQuota);
    expect(rows[rows.length - 1]?.column).toBe("quota");
  });

  test("an account with room is not an attention row", () => {
    expect(
      rowsForView("attention", withQuota).some(
        (each) => each.column === "quota" && each.key === "openai subscription",
      ),
    ).toBe(false);
  });

  test("the row says which windows are spent, their resets, and the rungs they stop", () => {
    // All three halves are what the operator decides on: whether to wait it
    // out, or to move the work onto a rung spending a different account — and
    // which rungs those are.
    const row = rowsForView("attention", withQuota).find(
      (each) => each.column === "quota" && each.key === "opencode go",
    );
    expect(row?.label).toContain("out of quota");
    expect(row?.label).toContain("opencode go");
    expect(row?.detail).toContain("monthly 100%");
    expect(row?.detail).toContain("resets in 2d");
    expect(row?.detail).toContain("stops: pro, sonnet");
  });

  test("a spent account names the reviewers it stops as reviewers", () => {
    const reading: FleetState = {
      ...withQuota,
      providers: [provider(GO, spent, ["sonnet"], undefined, ["sonnet"])],
    };
    const row = rowsForView("attention", reading).find((each) => each.column === "quota");
    expect(row?.detail).toContain("stops: sonnet, reviewer sonnet");
  });

  test("an account on break says until when and which windows put it there", () => {
    const until = new Date(Date.now() + 6 * 3_600_000);
    const onBreak = {
      until,
      windows: [{ window: "seven_day", usedPercent: 12.4, elapsedPercent: 5.5, until }],
    };
    const resting: FleetState = {
      ...state,
      providers: [{ ...provider(OPENAI, spare, ["plus"]), onBreak }],
    };
    const [row] = rowsForView("quota", resting);
    expect(row?.label).toBe("on break  openai subscription [plus]");
    expect(row?.detail).toContain("on break until");
    expect(row?.detail).toContain("seven_day 12% used, 5% elapsed");
    // It interrupts: attention carries it as it carries a spent account.
    expect(rowsForView("attention", resting).some((each) => each.column === "quota")).toBe(true);
  });

  test("the quota view lists every account, healthy and spent", () => {
    const rows = rowsForView("quota", withQuota);
    expect(rows.map((each) => each.key)).toEqual(["opencode go", "openai subscription"]);
    expect(rows[0]?.label).toContain("out of quota");
    // An account with room is just itself: the windows carry the story.
    expect(rows[1]?.label).toBe("openai subscription [plus]");
    expect(rows[1]?.detail).toContain("primary (1w) 29%");
  });

  test("an unreadable account is a quota-view row that attention passes over", () => {
    const broken = provider(
      spendsAccount({ vendor: "anthropic", login: "subscription" }),
      { plan: undefined, allowances: [] },
      ["claude"],
      "oauth token expired — run claude once",
    );
    const rows = rowsForView("quota", { ...state, providers: [broken] });
    expect(rows[0]?.label).toContain("unreadable");
    expect(rows[0]?.detail).toContain("token expired");
    expect(
      rowsForView("attention", { ...state, providers: [broken] }).some(
        (each) => each.column === "quota",
      ),
    ).toBe(false);
  });

  test("an unreadable account held by a usage wall is one row that shows the wall and its end", () => {
    const zen = spendsAccount({ vendor: "opencode", login: "zen" });
    const held = {
      ...provider(zen, { plan: undefined, allowances: [] }, [], "no usage source"),
      holds: [
        {
          account: "opencode zen",
          scope: { _tag: "Account", account: "opencode zen" },
          spends: zen,
          until: new Date(Date.now() + 3_600_000),
          wall: "Free usage limit reached.",
          rungs: ["free"],
          reviewers: [],
        } satisfies Provider["holds"][number],
      ],
    };
    const rows = rowsForView("quota", { ...state, providers: [held] });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toContain("on hold");
    expect(rows[0]?.detail).toContain("Free usage limit reached.");
  });

  test("takes no key, because nothing on this row is the fix", () => {
    const row = rowsForView("attention", withQuota).find((each) => each.column === "quota");
    expect(actionsFor("quota", row)).toEqual([]);
  });
});

describe("orphaned workspaces", () => {
  // A task can be deleted while its workspace is open. Nothing in the pipeline
  // mentions it after that — no column, no slot, no dispatch — so without this
  // row it stays open forever holding a worktree nobody can name.
  const orphaned: FleetState = {
    ...state,
    orphans: [{ ...worker("ts-gone", "gone"), directory: "/tmp/worktrees/ts-gone" }],
  };

  test("sits between the unread branches and the held projects", () => {
    expect(rowsForView("attention", orphaned).map((each) => each.column)).toEqual([
      "decisions",
      "yours",
      "stale",
      "unreviewed",
      "orphans",
      "held",
    ]);
  });

  test("names the workspace and the directory to look in", () => {
    const found = rowsForView("attention", orphaned).find((each) => each.key === "ts-gone");
    expect(found?.label).toBe("no such task");
    expect(found?.detail).toBe("/tmp/worktrees/ts-gone");
  });

  // Nothing remains to retry, release or lower: the store has forgotten the
  // task, so closing the workspace is the only thing left that is true.
  test("takes only the close key", () => {
    const found = rowsForView("attention", orphaned).find((each) => each.key === "ts-gone");
    expect(found && actionsFor(found.column, found)).toEqual(["close"]);
  });
});

describe("taskRowOf", () => {
  test("uses the dashboard actions for a returned landing row", () => {
    const returned = {
      ...active(task("ts-returned", "in_progress", []), undefined),
      cause: { _tag: "LandingReturned" as const, detail: "pull request closed" },
    };
    const landing = taskRowOf({ ...state, decisions: [returned] }, returned.task.id);
    expect(landing).toMatchObject({
      column: "decisions",
      label: "landing returned  task ts-returned",
      actions: ["intervene", "requeue-fresh", "cancel"],
    });
  });
});

describe("publishedOf", () => {
  test("publishes every view's rows with the commands each takes, in a shape its schema reads back", () => {
    const published = publishedOf(
      {
        ...state,
        projects: [
          {
            name: "pty",
            directory: "/build/pty",
            verify: undefined,
            preview: undefined,
            removing: false,
          },
        ],
      },
      Option.some(statusOf(state)),
    );
    expect(S.decodeUnknownSync(Published)(JSON.parse(JSON.stringify(published)))).toEqual(
      published,
    );
    // The default policy is running, with no queue and no fallback.
    expect(published.dispatcher).toEqual({ state: "running" });
    expect(published.policy).toEqual(DEFAULT_POLICY);
    // The queue is read with `foreman queue`, not published.
    expect(published.rows.some((row) => row.view === "queue")).toBe(false);
    const parked = published.rows.find((row) => row.key === "ts-y1");
    expect(parked?.view).toBe("attention");
    // The panel filters to the shown space by this, and a ready task carries
    // its project only on the task.
    expect(parked?.project).toBe(state.yours[0]!.project);
  });

  test("publishes where each task stands and which projects are stopped", () => {
    const author = EXAMPLE_PIPELINES.worktree.nodes.find(
      (node): node is AgentNode => node.kind === "agent" && node.role === "author",
    )!;
    const published = publishedOf(
      {
        ...state,
        pipelines: new Map([["fibrae", { _tag: "Stopped", problems: ["no source"] }]]),
        placed: [
          {
            task: {
              ...task("ts-a", "in_progress", []),
              runs: [
                {
                  id: 1,
                  task: "ts-a",
                  role: "author",
                  work: "build",
                  session: Option.none(),
                  rung: Option.some("cheap"),
                  node: Option.some(author.id),
                  commit: Option.some("c1"),
                  base: Option.none(),
                  ending: Option.some("done"),
                  rounds: Option.none(),
                  open: false,
                  landed: false,
                  startedAt: Option.none(),
                  wall: Option.none(),
                  turnEndedAt: Option.none(),
                },
                {
                  id: 2,
                  task: "ts-a",
                  role: "review",
                  work: "review",
                  session: Option.none(),
                  rung: Option.none(),
                  node: Option.none(),
                  commit: Option.none(),
                  base: Option.none(),
                  ending: Option.none(),
                  rounds: Option.none(),
                  open: true,
                  landed: false,
                  startedAt: Option.some(new Date("2026-12-08T00:00:00.000Z")),
                  wall: Option.none(),
                  turnEndedAt: Option.none(),
                },
              ],
            },
            placement: {
              _tag: "At",
              node: author,
              state: "waiting",
              gates: [{ id: "start", step: "author" }],
              ahead: 3,
              stands: "queue",
              via: { from: "start", port: "next" },
              handedBy: null,
            },
          },
          { task: task("ts-b", "open", []), placement: { _tag: "Parked", node: "attention" } },
          { task: task("ts-c", "open", []), placement: { _tag: "Outside" } },
        ],
      },
      Option.none(),
    );
    expect(published.placements).toEqual([
      {
        key: "ts-a",
        label: "task ts-a",
        project: "fibrae",
        parent: null,
        node: author.id,
        stands: "queue",
        via: { from: "start", port: "next" },
        state: "waiting",
        gates: [{ id: "start", step: "author" }],
        column: "queue",
        stage: "author",
        handedBy: null,
        step: null,
        terminal: null,
        startedAt: "2026-12-08T00:00:00.000Z",
        url: null,
        pr: null,
        runs: [
          { node: author.id, role: "author", rung: "cheap", open: false, ending: "done" },
          { node: null, role: "review", rung: null, open: true, ending: null },
        ],
      },
      {
        key: "ts-b",
        label: "task ts-b",
        project: "fibrae",
        parent: null,
        node: "attention",
        stands: "attention",
        via: null,
        state: "parked",
        gates: [],
        column: "needs-you",
        stage: null,
        handedBy: null,
        step: null,
        terminal: null,
        startedAt: null,
        url: null,
        pr: null,
        runs: [],
      },
    ]);
    expect(published.stopped).toEqual([{ project: "fibrae", problems: ["no source"] }]);
    expect(S.decodeUnknownSync(Published)(JSON.parse(JSON.stringify(published)))).toEqual(
      published,
    );
  });

  test("names the terminal of the role a placement's block runs, else none", () => {
    const review = EXAMPLE_PIPELINES.worktree.nodes.find(
      (node): node is AgentNode => node.kind === "agent" && node.role === "review",
    )!;
    const published = publishedOf(
      {
        ...state,
        workers: [
          {
            ...worker("ts-a", "working"),
            roles: new Map([
              ["author", { address: "t1", state: "settled", since: undefined }],
              ["review", { address: "t2", state: "working", since: undefined }],
            ]),
          },
        ],
        placed: [
          {
            task: task("ts-a", "in_progress", []),
            placement: {
              _tag: "At",
              node: review,
              state: "running",
              gates: [],
              ahead: 1,
              stands: review.id,
              via: null,
              handedBy: null,
            },
          },
          { task: task("ts-b", "open", []), placement: { _tag: "Parked", node: "attention" } },
        ],
      },
      Option.none(),
    );
    expect(published.placements.map(({ key, terminal }) => ({ key, terminal }))).toEqual([
      { key: "ts-a", terminal: "t2" },
      { key: "ts-b", terminal: null },
    ]);
  });

  test("prints a queued task with the commands its queue row takes and its page", () => {
    const failed = state.queue[1]!;
    const linked = { ...state, urls: new Map([[failed.id, "https://github.com/o/r/issues/2"]]) };
    expect(publishedRow("queue", linked)(queueRow(failed))).toEqual({
      view: "queue",
      key: failed.id,
      label: `${failed.project}  ${failed.title}`,
      detail: null,
      project: failed.project,
      parent: null,
      epic: false,
      queued: null,
      actions: ["complete", "intervene", "descend"],
      url: "https://github.com/o/r/issues/2",
      pr: null,
    });
  });

  test("leads each queued epic's first task with the epic, keeping the tasks' order", () => {
    const epic = {
      ...task("ep-drive", "in_progress", []),
      type: "epic" as const,
      title: "Drive the release",
    };
    const [first, second] = state.queue;
    const queue = [
      { ...first!, parent: Option.none() },
      { ...second!, parent: Option.some("ep-drive") },
      { ...first!, id: "ts-q9", parent: Option.some("ep-drive") },
    ];
    const rows = publishedQueue(
      queue,
      [{ epic, children: [task("ts-done", "done", []), task("ts-open", "open", [])] }],
      [],
    );
    expect(rows.map((row) => row.key)).toEqual([first!.id, "ep-drive", second!.id, "ts-q9"]);
    expect(rows[1]).toMatchObject({ epic: true, parent: null, actions: [] });
    expect(rows[1]?.label).toContain("1/2");
    expect(rows[2]).toMatchObject({ epic: false, parent: "ep-drive" });
  });

  test("numbers each work-queue entry by its place in the work queue, and no other row", () => {
    const [first, second] = state.queue;
    const rows = publishedQueue([first!, second!], [], [second!.id, "ts-not-queued"]);
    expect(rows.map((row) => [row.key, row.queued])).toEqual([
      [first!.id, null],
      [second!.id, 1],
    ]);
  });

  test("names no dispatcher for a one-shot read", () => {
    expect(publishedOf(state, Option.none()).dispatcher).toBeNull();
  });

  test("carries why a dispatcher failed, in a shape its schema reads back", () => {
    const published = publishedOf(
      state,
      Option.some({ state: "failed", detail: "tasks: command not found" }),
    );
    expect(S.decodeUnknownSync(Published)(JSON.parse(JSON.stringify(published)))).toEqual(
      published,
    );
  });

  it.live("replaces the file whole, leaving no temporary beside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "published-" });
      const path = `${folder}/state.json`;
      const write = (dispatcher: Option.Option<DispatcherStatus>) =>
        writePublished(path, publishedOf(state, dispatcher));
      yield* write(Option.some({ state: "running" }));
      yield* write(Option.none());
      expect(JSON.parse(yield* fs.readFileString(path)).dispatcher).toBeNull();
      expect(yield* fs.readDirectory(folder)).toEqual(["state.json"]);
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

describe("pull requests and projects in the published reading", () => {
  const pr = {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    head: "c1",
    base: "main",
    mergeState: "CLEAN",
    reviewed: [],
  } as const;
  const atLand = task("ts-pr", "in_progress", []);
  // The land gate as the plan decided it: merging, asked, or denied.
  const reading = (checks: "pending" | "pass" | "fail" | "none", merging: boolean): FleetState => ({
    ...state,
    merging: new Set(merging ? [atLand.id] : []),
    placed: [{ task: atLand, placement: { _tag: "Outside" } }],
    pullRequests: new Map([
      [atLand.id, { _tag: "Open", pr, checks: { verdict: checks, output: "" } }],
    ]),
  });

  test("an open PR waits on its checks, then on the plan's merge", () => {
    expect(pullRequestView(reading("pending", true), atLand.id)).toEqual({
      number: 7,
      url: pr.url,
      state: "open",
      checks: "pending",
      waiting: "checks",
    });
    expect(pullRequestView(reading("none", false), atLand.id)?.waiting).toBe("github");
    expect(pullRequestView(reading("pass", true), atLand.id)?.waiting).toBeUndefined();
    expect(pullRequestView(reading("fail", false), atLand.id)).toMatchObject({
      checks: "failing",
      waiting: undefined,
    });
  });

  test("a merged PR reads merged, and no reading shows no PR", () => {
    const merged: FleetState = {
      ...state,
      pullRequests: new Map([[atLand.id, { _tag: "Merged", pr: { ...pr, state: "MERGED" } }]]),
    };
    expect(pullRequestView(merged, atLand.id)?.state).toBe("merged");
    expect(pullRequestView(state, atLand.id)).toBeUndefined();
  });

  test("each project carries its tracker, its repo and why it is unreachable", () => {
    const project = (name: string) => ({
      name,
      directory: `/src/${name}`,
      verify: undefined,
      preview: undefined,
      removing: false,
    });
    const published = publishedOf(
      {
        ...state,
        projects: [project("alpha"), project("beta")],
        policy: { ...DEFAULT_POLICY, projects: { beta: { tracker: "github" } } },
        repos: new Map([["beta", "o/beta"]]),
        held: [{ project: "beta", reason: "unreachable", detail: "gh auth status: signed out" }],
      },
      Option.none(),
    );
    expect(
      published.projects.map(({ name, tracker, repo, unreachable }) => ({
        name,
        tracker,
        repo,
        unreachable,
      })),
    ).toEqual([
      { name: "alpha", tracker: "tasks", repo: null, unreachable: null },
      {
        name: "beta",
        tracker: "github",
        repo: "o/beta",
        unreachable: "gh auth status: signed out",
      },
    ]);
  });
});

describe("the idle fleet row", () => {
  const since = new Date(Date.now() - 20 * 60_000);

  test("names why nothing runs and leads the attention view", () => {
    const rows = rowsForView("attention", {
      ...state,
      idle: { why: { _tag: "QueueEmpty" }, since },
    });
    expect(rows[0]).toMatchObject({
      column: "idle",
      label: "fleet idle  queue empty",
    });
    expect(rows[0]?.detail).toContain("queue work");
  });

  test("an account break names when the first account frees", () => {
    const freesAt = new Date(Date.now() + 3 * 3_600_000);
    const [row] = rowsForView("attention", {
      ...state,
      idle: { why: { _tag: "AllOnBreak", freesAt }, since },
    });
    expect(row?.label).toBe("fleet idle  eligible accounts on break or spent");
    expect(row?.detail).toContain("first account frees in");
  });

  test("a fleet that is not idle has no row", () => {
    expect(rowsForView("attention", state).some((row) => row.column === "idle")).toBe(false);
  });
});
