import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Layer, Option, Stdio, Stream, SubscriptionRef } from "effect";
import {
  type Caller,
  dispatchQueued,
  notQueued,
  recordTurnState,
  fileTask,
  followChanges,
  watchEnded,
  type Dispatching,
  type Filing,
} from "./commands.ts";
import { type Authored, EMPTY_FLEET, type FleetState } from "./dispatcher/index.ts";
import type { CallerRole, Worker } from "./fleet.ts";
import type { Item } from "./records.ts";
import { Tracker } from "./tracker.ts";
import { Records } from "./records.ts";
import type { Policy } from "./policy.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { publishedOf } from "./published.ts";
import type { Published, PublishedRow } from "./published-schema.ts";
import { statusLines } from "./commands.ts";
import { SERVE_NOT_RUNNING } from "./serve-notice.ts";

const FILED = "ts-new";

const task = (id: string): Item => ({
  id,
  title: `task ${id}`,
  status: "open",
  project: "fibrae",
  type: "task",
  priority: 2,
  labels: [],
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(0),
  closedAt: Option.none(),
  createdAt: new Date(0),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
});

type Added = Parameters<Tracker["Service"]["add"]>[0];

interface Setup {
  readonly stdin?: string;
  readonly queued?: ReadonlyArray<Item>;
  /** Registered projects. */
  readonly open?: ReadonlyArray<string>;
  readonly parked?: ReadonlyArray<Item>;
  /** The policy's slot limit, and how many of the fleet's agents are working. */
  readonly slots?: number;
  readonly busy?: number;
  /** The party the caller acts for; the operator when absent. */
  readonly role?: CallerRole;
  /** What the dispatcher's author answers; it starts the rung asked for, else `cheap`. */
  readonly answer?: Authored;
  /** Draws the worktree example for `fibrae` and changes the policy it runs under. */
  readonly drawn?: (policy: Policy) => Policy;
}

/**
 * The doubles one command runs against: a tracker that answers `FILED`, a
 * dispatcher whose reading queues `queued` and whose author answers `answer`,
 * and a caller that may be a fleet worker. Each records what it was asked.
 */
const doubles = (setup: Setup) =>
  Effect.gen(function* () {
    const added: Array<Added> = [];
    const authored: Array<{ task: string; rung: Option.Option<string> }> = [];
    const tracker: Pick<Tracker["Service"], "add"> = {
      add: (filed) => Effect.sync(() => (added.push(filed), FILED)),
    };
    const dispatcher: Dispatching = {
      read: Effect.void,
      state: yield* SubscriptionRef.make<FleetState>({
        ...EMPTY_FLEET,
        queue: setup.queued ?? [],
        pipelines:
          setup.drawn === undefined
            ? new Map()
            : new Map([
                [
                  "fibrae",
                  { _tag: "Runs", pipeline: EXAMPLE_PIPELINES.worktree, drawn: true } as const,
                ],
              ]),
        yours: setup.parked ?? [],
        policy: (setup.drawn ?? ((policy: Policy) => policy))({
          ...EMPTY_FLEET.policy,
          slots: setup.slots ?? EMPTY_FLEET.policy.slots,
        }),
        workers: Array.from({ length: setup.busy ?? 0 }, (_, index) =>
          busyWorker(`ts-busy${index}`),
        ),
        projects: (setup.open ?? []).map((name) => ({
          name,
          directory: `/build/${name}`,
          verify: undefined,
          preview: undefined,
          removing: false,
        })),
      }),
      author: (queued, rung) =>
        Effect.sync((): Authored => {
          authored.push({ task: queued.id, rung });
          return setup.answer ?? { _tag: "Started", rung: Option.getOrElse(rung, () => "cheap") };
        }),
    };
    const caller: Caller = { callerRole: Effect.succeed(setup.role ?? "operator") };
    return { tracker, dispatcher, caller, added, authored };
  });

/** Runs one command over the doubles, and answers its refusal and what each double was asked. */
const run = (
  setup: Setup,
  command: (
    made: Effect.Success<ReturnType<typeof doubles>>,
  ) => Effect.Effect<void, Effect.Error<ReturnType<typeof fileTask>>, Stdio.Stdio>,
) =>
  Effect.gen(function* () {
    const made = yield* doubles(setup);
    const refused = yield* command(made).pipe(
      Effect.as(Option.none<string>()),
      Effect.catchTag("Refused", (refusal) => Effect.succeedSome(refusal.detail)),
    );
    return { refused, added: made.added, authored: made.authored };
  }).pipe(
    Effect.provide(
      Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(setup.stdin ?? "")) }),
    ),
  );

/** Runs `foreman add` with `filing` over the defaults. */
const file = (filing: Partial<Filing>, setup: Setup) =>
  run(setup, ({ tracker, dispatcher, caller }) =>
    fileTask(
      {
        title: "a task",
        project: "fibrae",
        description: "",
        labels: [],
        reference: Option.none(),
        dispatch: false,
        rung: Option.none(),
        status: "open",
        ...filing,
      },
      tracker,
      dispatcher,
      caller,
    ),
  );

/** Runs `foreman dispatch <id>`. */
const dispatch = (id: string, setup: Setup) =>
  run(setup, ({ dispatcher, caller }) => dispatchQueued(dispatcher, caller, id, Option.none()));

/** A workspace whose author is working, so it holds one slot. */
const busyWorker = (id: string): Worker => ({
  task: id,
  directory: `/worktrees/${id}`,
  repository: "/build/fibrae",
  worktree: `/worktrees/${id}`,
  state: "working",
  since: undefined,
  owner: "foreman",
  roles: new Map([["author", { state: "working", since: undefined }]]),
});

const NO_BLOCK: Authored = { _tag: "NoAuthorBlock", project: "fibrae" };
const NO_BLOCK_REASON = "the task's route in fibrae's pipeline has no author block ahead of it";
const WORKER_REFUSAL =
  "a fleet worker files tasks but never dispatches them: run foreman add without --dispatch, and the operator dispatches";

describe("foreman add", () => {
  it.live("- reads the description from stdin, without the newline a heredoc adds", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file(
        { description: "-", labels: ["size:2"] },
        { stdin: "what to do\nand when it is done\n" },
      );
      expect(refused).toEqual(Option.none());
      expect(added).toEqual([
        {
          project: "fibrae",
          title: "a task",
          description: "what to do\nand when it is done",
          labels: ["size:2"],
          status: "open",
        },
      ]);
    }),
  );

  it.live("--proposed files the task as proposed", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file({ status: "proposed" }, {});
      expect(refused).toEqual(Option.none());
      expect(added).toEqual([
        {
          project: "fibrae",
          title: "a task",
          description: "",
          labels: [],
          status: "proposed",
        },
      ]);
    }),
  );

  it.live("--ref is stored as a task label", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file({ reference: Option.some("thread-42") }, {});
      expect(refused).toEqual(Option.none());
      expect(added[0]?.labels).toEqual(["ref:thread-42"]);
    }),
  );

  it.live("--rung without --dispatch is refused before anything is filed", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file({ rung: Option.some("cheap") }, {});
      expect(refused).toEqual(
        Option.some("--rung names the rung of a dispatch, so it needs --dispatch"),
      );
      expect(added).toEqual([]);
    }),
  );

  it.live("--dispatch hands the filed task to the author path, on the rung named", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* file(
        { dispatch: true, rung: Option.some("strong") },
        { queued: [task("ts-other"), task(FILED)] },
      );
      expect(refused).toEqual(Option.none());
      expect(authored).toEqual([{ task: FILED, rung: Option.some("strong") }]);
    }),
  );

  it.live("a refused dispatch names the task it left filed", () =>
    Effect.gen(function* () {
      const { refused, added, authored } = yield* file({ dispatch: true }, { queued: [] });
      expect(refused).toEqual(
        Option.some(
          `${FILED} is filed but not dispatched: ${notQueued(FILED, { projects: [], yours: [] })}`,
        ),
      );
      expect(added).toHaveLength(1);
      expect(authored).toEqual([]);
    }),
  );

  it.live("an unknown rung is refused after filing, and names the task", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file(
        { dispatch: true, rung: Option.some("missing") },
        {
          queued: [task(FILED)],
          answer: { _tag: "UnknownRung", rung: "missing", rungs: ["cheap", "strong"] },
        },
      );
      expect(refused).toEqual(
        Option.some(
          `${FILED} is filed but not dispatched: no dispatchable rung missing; rungs: cheap, strong`,
        ),
      );
      expect(added).toHaveLength(1);
    }),
  );

  it.live("an author that starts nothing is refused after filing, with its reason", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file(
        { dispatch: true },
        { queued: [task(FILED)], answer: NO_BLOCK },
      );
      expect(refused).toEqual(
        Option.some(`${FILED} is filed but not dispatched: ${NO_BLOCK_REASON}`),
      );
      expect(added).toHaveLength(1);
    }),
  );

  it.live("a fleet worker files a task", () =>
    Effect.gen(function* () {
      const { refused, added } = yield* file({}, { role: "worker" });
      expect(refused).toEqual(Option.none());
      expect(added).toHaveLength(1);
    }),
  );

  it.live("a fleet worker's --dispatch is refused before anything is filed", () =>
    Effect.gen(function* () {
      const { refused, added, authored } = yield* file(
        { dispatch: true },
        { role: "worker", queued: [task(FILED)] },
      );
      expect(refused).toEqual(Option.some(WORKER_REFUSAL));
      expect(added).toEqual([]);
      expect(authored).toEqual([]);
    }),
  );
});

describe("foreman watch", () => {
  it.live("prints one row per change and ends on the returned state", () =>
    Effect.gen(function* () {
      const states = ["author", "author", "review", "returned"];
      const printed: Array<string> = [];
      yield* followChanges({
        next: Effect.void,
        read: () => Effect.sync(() => states.shift() ?? "returned"),
        key: (state) => state,
        ended: (state) => state === "returned",
        print: (state) => Effect.sync(() => void printed.push(state)),
      });
      expect(printed).toEqual(["author", "review", "returned"]);
    }),
  );

  test("a landing that fails verification ends the watch: the task is open again, its last exit approved", () => {
    expect(watchEnded({ status: "open", returnedToQueue: false })).toBe(true);
    expect(watchEnded({ status: "in_progress", returnedToQueue: false })).toBe(false);
    expect(watchEnded({ status: "in_progress", returnedToQueue: true })).toBe(true);
  });
});

describe("foreman dispatch", () => {
  it.live("the operator starts a queued task's author", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", { queued: [task("ts-1")] });
      expect(refused).toEqual(Option.none());
      expect(authored).toEqual([{ task: "ts-1", rung: Option.none() }]);
    }),
  );

  it.live("the checkup is refused dispatch, and no author is asked", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", {
        role: "checkup",
        queued: [task("ts-1")],
      });
      expect(refused).toEqual(
        Option.some("the checkup never dispatches: the operator starts agents"),
      );
      expect(authored).toEqual([]);
    }),
  );

  it.live("a fleet worker is refused, and no author is asked", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", {
        role: "worker",
        queued: [task("ts-1")],
      });
      expect(refused).toEqual(Option.some(WORKER_REFUSAL));
      expect(authored).toEqual([]);
    }),
  );

  it.live("a task outside the queue is refused with the registered projects", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", { open: ["setlist", "fibrae"] });
      expect(refused).toEqual(
        Option.some(
          "ts-1 is not in the queue, which holds ready tasks of the registered projects (setlist, fibrae). If it is ready and its project is not listed, register its checkout with foreman project add.",
        ),
      );
      expect(authored).toEqual([]);
    }),
  );

  it.live("a dispatch that would pass the slot limit is refused, and no author is asked", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", {
        queued: [task("ts-1")],
        slots: 2,
        busy: 2,
      });
      expect(refused).toEqual(
        Option.some(
          "no free slot: 2 live agents are running and the policy allows 2. Wait for one to finish, or raise the limit with foreman policy slots <n>.",
        ),
      );
      expect(authored).toEqual([]);
    }),
  );

  it.live("a dispatch with a free slot starts the author", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", {
        queued: [task("ts-1")],
        slots: 2,
        busy: 1,
      });
      expect(refused).toEqual(Option.none());
      expect(authored).toEqual([{ task: "ts-1", rung: Option.none() }]);
    }),
  );

  it.live("a hand dispatch is the operator's override: a paused project does not stop it", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", {
        queued: [task("ts-1")],
        drawn: (policy) => ({
          ...policy,
          projects: { ...policy.projects, fibrae: { paused: true } },
        }),
      });
      expect(refused).toEqual(Option.none());
      expect(authored).toHaveLength(1);
    }),
  );

  it.live("a task in the queue starts its author under a drawn pipeline", () =>
    Effect.gen(function* () {
      const { refused, authored } = yield* dispatch("ts-1", {
        queued: [task("ts-1")],
      });
      expect(refused).toEqual(Option.none());
      expect(authored).toHaveLength(1);
    }),
  );

  it.live("a parked task is refused with the way to unpark it", () =>
    Effect.gen(function* () {
      const { refused } = yield* dispatch("ts-1", { parked: [task("ts-1")] });
      expect(refused).toEqual(
        Option.some(
          "ts-1 is parked for you: write the decision into the task, then foreman descend ts-1",
        ),
      );
    }),
  );

  it.live("an author that starts nothing is refused with its reason, not reported dispatched", () =>
    Effect.gen(function* () {
      const { refused } = yield* dispatch("ts-1", { queued: [task("ts-1")], answer: NO_BLOCK });
      expect(refused).toEqual(Option.some(NO_BLOCK_REASON));
    }),
  );
});

describe("foreman status output", () => {
  const row: PublishedRow = {
    view: "queue",
    key: "ts-1",
    label: "a queued task",
    detail: null,
    project: "foreman",
    parent: null,
    epic: false,
    actions: ["dispatch"],
    queued: 1,
    url: null,
    pr: null,
  };
  const reading = (rows: ReadonlyArray<PublishedRow>): Published => ({
    ...publishedOf(EMPTY_FLEET, Option.none()),
    rows,
  });

  test("leads with the notice when no serve runs, before the rows", () => {
    const lines = statusLines(reading([row]), Option.some(SERVE_NOT_RUNNING));
    expect(lines[0]).toBe(SERVE_NOT_RUNNING);
    expect(lines[1]).toContain("ts-1");
  });

  test("carries no warning while serve runs", () => {
    const lines = statusLines(reading([row]), Option.none());
    expect(lines.some((line) => line.includes("serve is not running"))).toBe(false);
    expect(lines[0]).toContain("ts-1");
  });

  test("with no rows and no serve, the notice comes before the empty message", () => {
    expect(statusLines(reading([]), Option.some(SERVE_NOT_RUNNING))).toEqual([
      SERVE_NOT_RUNNING,
      "nothing queued, working or waiting",
    ]);
  });
});

describe("foreman turn", () => {
  /** Runs `recordTurnState` with the agent environment `env`; answers what it wrote, logged and refused. */
  const turned = (
    state: "ended" | "started",
    env: Record<string, string | undefined>,
    written: "written" | "stale" = "written",
  ) => {
    const calls: Array<{ role: string; at: Date | null; run: number | undefined }> = [];
    const logs: string[] = [];
    const records = {
      recordTurn: (_task: string, role: string, at: Date | null, run?: number) =>
        Effect.sync(() => {
          calls.push({ role, at, run });
          return written;
        }),
      show: () => Effect.succeed({ runs: [] }),
    } as unknown as Records["Service"];
    const tracker = {
      log: (_task: string, line: string) => Effect.sync(() => void logs.push(line)),
    } as unknown as Tracker["Service"];
    const before = { role: process.env["FOREMAN_ROLE"], run: process.env["FOREMAN_RUN"] };
    const set = (name: string, value: string | undefined) =>
      value === undefined ? delete process.env[name] : (process.env[name] = value);
    set("FOREMAN_ROLE", env["FOREMAN_ROLE"]);
    set("FOREMAN_RUN", env["FOREMAN_RUN"]);
    return recordTurnState("ts-1", state).pipe(
      Effect.as(Option.none<string>()),
      Effect.catchTag("Refused", (refusal) => Effect.succeedSome(refusal.detail)),
      Effect.provide(Layer.merge(Layer.succeed(Records, records), Layer.succeed(Tracker, tracker))),
      Effect.ensuring(
        Effect.sync(() => {
          set("FOREMAN_ROLE", before.role);
          set("FOREMAN_RUN", before.run);
        }),
      ),
      Effect.map((refused) => ({ refused, calls, logs })),
    );
  };

  it.live("an ended turn stamps the run, and a started turn clears it", () =>
    Effect.gen(function* () {
      const ended = yield* turned("ended", { FOREMAN_ROLE: "author", FOREMAN_RUN: "7" });
      expect(ended.refused).toEqual(Option.none());
      expect(ended.calls).toHaveLength(1);
      expect(ended.calls[0]).toMatchObject({ role: "author", run: 7 });
      expect(ended.calls[0]!.at).toBeInstanceOf(Date);

      const started = yield* turned("started", { FOREMAN_ROLE: "review", FOREMAN_RUN: "8" });
      expect(started.calls).toEqual([{ role: "review", at: null, run: 8 }]);
    }),
  );

  it.live("refuses outside an agent's terminal and writes nothing", () =>
    Effect.gen(function* () {
      const result = yield* turned("ended", {});
      expect(Option.isSome(result.refused)).toBe(true);
      expect(result.calls).toEqual([]);
    }),
  );

  it.live("refuses a run the fence dropped, and logs the refusal on the task", () =>
    Effect.gen(function* () {
      const result = yield* turned("ended", { FOREMAN_ROLE: "author", FOREMAN_RUN: "7" }, "stale");
      expect(Option.isSome(result.refused)).toBe(true);
      expect(result.logs).toHaveLength(1);
    }),
  );
});
