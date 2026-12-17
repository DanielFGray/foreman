import { describe, expect, test } from "bun:test";
import { attemptsOf, historyOf, projectTabOf, tabCommand } from "./card-tabs.js";

const none = { _id: "Option", _tag: "None" };
const some = (value) => ({ _id: "Option", _tag: "Some", value });
const showRun = (id, extra = {}) => ({
  id,
  work: "build",
  rung: some("opus"),
  ending: none,
  wall: none,
  rounds: none,
  open: false,
  landed: false,
  ...extra,
});

describe("attemptsOf", () => {
  test("lists every run newest first, a landed run as landed and a review's ending as its own", () => {
    const attempts = attemptsOf([
      showRun(1, { ending: some("walled"), wall: some("usage limit"), rounds: some(2) }),
      showRun(2, { work: "review", rung: some("sonnet"), ending: some("returned") }),
      showRun(3, { ending: some("done"), landed: true }),
      showRun(4, { open: true }),
    ]);
    expect(attempts).toEqual([
      { id: 4, work: "build", rung: "opus", ending: "running", wall: null, rounds: null },
      { id: 3, work: "build", rung: "opus", ending: "landed", wall: null, rounds: null },
      { id: 2, work: "review", rung: "sonnet", ending: "returned", wall: null, rounds: null },
      { id: 1, work: "build", rung: "opus", ending: "walled", wall: "usage limit", rounds: 2 },
    ]);
  });

  test("a closed run with no ending says so, and a run with no rung has none", () => {
    expect(attemptsOf([showRun(1, { rung: none })])[0]).toMatchObject({ rung: null, ending: "no ending" });
  });
});

const queueRow = (key, title, extra = {}) => ({
  key,
  label: `p  ${title}`,
  project: "p",
  epic: false,
  queued: null,
  ...extra,
});

describe("projectTabOf", () => {
  const alerts = [
    { scope: "task", key: "t1", project: "p", text: "needs you", detail: null, actions: ["approve"], protectedHold: "h1" },
    { scope: "line", key: null, project: "other", text: "x", detail: null, actions: [] },
    { scope: "floor", key: null, project: null, text: "the dispatcher stopped", detail: "boom", actions: [] },
  ];

  test("needs-you is the project's own alerts, with their actions and hold", () => {
    expect(projectTabOf(alerts, null, "p").needsYou).toEqual([
      { key: "t1", text: "needs you", detail: null, actions: ["approve"], protectedHold: "h1" },
    ]);
  });

  test("an alert with no hold carries none, so it offers no approve", () => {
    const [alert] = projectTabOf([{ ...alerts[0], protectedHold: undefined }], null, "p").needsYou;
    expect("protectedHold" in alert).toBe(false);
  });

  test("entries are the work queue's rows in its order; next is the first three other tasks", () => {
    const rows = [
      queueRow("ep-1", "1/3  An epic", { epic: true, queued: 5 }),
      queueRow("t-a", "Granted by the epic", { parent: "ep-1" }),
      queueRow("t-b", "A task entry", { queued: 2 }),
      queueRow("t-c", "Third"),
      queueRow("ep-2", "0/1  An unqueued epic", { epic: true }),
      queueRow("t-d", "Fourth"),
      queueRow("t-e", "Fifth"),
    ];
    const tab = projectTabOf([], rows, "p");
    expect(tab.entries).toEqual([
      { key: "t-b", title: "A task entry", epic: false },
      { key: "ep-1", title: "1/3  An epic", epic: true },
    ]);
    expect(tab.next.map((row) => row.key)).toEqual(["t-a", "t-c", "t-d"]);
  });

  test("before the queue is read, entries and next are unknown, not empty", () => {
    expect(projectTabOf([], null, "p")).toMatchObject({ entries: null, next: null });
  });
});

const run = (id, extra = {}) => ({
  id,
  project: "p",
  task: `t${id}`,
  work: "build",
  rung: "opus",
  outcome: "handed-off",
  rounds: null,
  closedAt: `2026-12-1${id}T10:00:00.000Z`,
  ...extra,
});

describe("historyOf", () => {
  test("landings are author runs that committed or answered, newest first", () => {
    const history = historyOf([
      run(1, { outcome: "committed" }),
      run(2, { work: "review", outcome: "committed" }),
      run(3, { outcome: "answered", rung: null }),
      run(4),
    ]);
    expect(history.landings).toEqual([
      { task: "t3", rung: "by hand", at: Date.parse("2026-12-13T10:00:00.000Z") },
      { task: "t1", rung: "opus", at: Date.parse("2026-12-11T10:00:00.000Z") },
    ]);
  });

  test("each rung counts its author runs, its landings and its mean rounds, busiest first", () => {
    const history = historyOf([
      run(1, { outcome: "committed", rounds: 1 }),
      run(2, { rounds: 3 }),
      run(3, { rung: "haiku" }),
      run(4, { work: "review", rung: "haiku" }),
    ]);
    expect(history.rungs).toEqual([
      { rung: "opus", runs: 2, landed: 1, meanRounds: 2 },
      { rung: "haiku", runs: 1, landed: 0, meanRounds: null },
    ]);
  });
});

describe("tabCommand", () => {
  test("the Project tab reads the queue, History the runs of its window, Agent nothing", () => {
    const now = Date.parse("2026-12-31T00:00:00.000Z");
    expect(tabCommand("project", "p", now)).toEqual(["queue", "--json", "--project", "p"]);
    expect(tabCommand("history", "p", now)).toEqual([
      "runs",
      "--project",
      "p",
      "--json",
      "--since",
      "2026-12-01T00:00:00.000Z",
    ]);
    expect(tabCommand("agent", "p", now)).toBeNull();
  });
});
