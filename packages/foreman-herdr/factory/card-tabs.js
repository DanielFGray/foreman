// What the zoomed card's three tabs say: Agent (the focused task's attempts),
// Project (what needs the operator, the work queue, the next tasks) and History
// (recent landings and each rung's results). Pure, so `bun test` runs it;
// `card-tabs-view.js` draws it.
//
// Each fold keeps only the rows the card draws, because the card's props are
// stamped by `JSON.stringify` on every sync (`cardMoves`).

export const CARD_TABS = ["agent", "project", "history"];
// The Project and History tabs read foreman at most this often, and only while
// a card is zoomed and that tab shows.
export const TAB_REFRESH_MS = 10_000;
// History reads the runs that closed in this many days.
export const HISTORY_DAYS = 30;
const NEXT_TASKS = 3;
const LANDINGS = 5;

// The argv after `foreman` that reads a tab's data for `project`, or null for
// the Agent tab, whose task the floor already reads (`foreman show`).
export const tabCommand = (tab, project, now) => {
  if (tab === "project") return ["queue", "--json", "--project", project];
  if (tab === "history") {
    const since = new Date(now - HISTORY_DAYS * 24 * 3_600_000).toISOString();
    return ["runs", "--project", project, "--json", "--since", since];
  }
  return null;
};

// A task's runs (`foreman show --json`'s `runs`, oldest first, each optional
// field an encoded Option) as attempts, newest first. A review run carries the
// `returned` ending, so every run is an attempt, not only the author's.
export const attemptsOf = (runs) =>
  [...runs].reverse().map((run) => ({
    id: run.id,
    work: run.work,
    rung: optionOf(run.rung),
    ending: run.open ? "running" : run.landed ? "landed" : (optionOf(run.ending) ?? "no ending"),
    wall: optionOf(run.wall),
    rounds: optionOf(run.rounds),
  }));

// The Project tab: the alerts about `project` (parks, agents waiting on an
// answer, protected holds; each with the actions that answer it), its
// work-queue entries in the operator's order, and the first tasks of the
// task list.
//
// `rows` is `foreman queue --json --project`: the work queue's grants first,
// then the task list in score order. A row in the work queue carries its
// place; a task granted through a queued epic carries none, so the next tasks
// are the first ones that are neither an entry nor an epic.
export const projectTabOf = (alerts, rows, project) => {
  const named = (row) => ({ key: row.key, title: titleOf(row.label, project), epic: row.epic });
  return {
    needsYou: alerts
      .filter((alert) => alert.project === project)
      .map((alert) => ({
        key: alert.key,
        text: alert.text,
        detail: alert.detail,
        actions: alert.actions,
        // Absent, as on the alert: `choicesOf` offers approve and return only with a hold.
        ...(alert.protectedHold === undefined ? {} : { protectedHold: alert.protectedHold }),
      })),
    entries:
      rows === null
        ? null
        : rows
            .filter((row) => row.queued !== null)
            .sort((a, b) => a.queued - b.queued)
            .map(named),
    next:
      rows === null
        ? null
        : rows
            .filter((row) => row.queued === null && !row.epic)
            .slice(0, NEXT_TASKS)
            .map(named),
  };
};

// The History tab from `foreman runs --json` (oldest first, absent fields
// null): the latest landings and, per rung, its author runs, how many landed
// and their mean rounds. A run landed when it is an author's and its outcome
// is `committed` or `answered`, the rule `runOf` in `packages/tasks/src/runs.ts`
// gives every run's `landed`; its `closedAt` is when the author finished. A run
// started by hand has no rung. A landing's `at` is in milliseconds.
export const historyOf = (runs) => {
  const authored = runs.filter((run) => !REVIEW_WORK.has(run.work));
  const landed = authored.filter(isLanded);
  const byRung = new Map();
  for (const run of authored) {
    const rung = run.rung ?? "by hand";
    const line = byRung.get(rung) ?? { rung, runs: 0, landed: 0, rounds: [] };
    line.runs += 1;
    if (isLanded(run)) line.landed += 1;
    if (run.rounds !== null) line.rounds.push(run.rounds);
    byRung.set(rung, line);
  }
  return {
    days: HISTORY_DAYS,
    landings: landed
      .slice(-LANDINGS)
      .reverse()
      .map((run) => ({ task: run.task, rung: run.rung ?? "by hand", at: Date.parse(run.closedAt) })),
    rungs: [...byRung.values()]
      .sort((a, b) => b.runs - a.runs || a.rung.localeCompare(b.rung))
      .map(({ rounds, ...line }) => ({
        ...line,
        // Absent, not zero, when no run recorded its rounds.
        meanRounds: rounds.length === 0 ? null : rounds.reduce((sum, n) => sum + n, 0) / rounds.length,
      })),
  };
};

// The work that is no author's (`roleOf` in `packages/tasks/src/runs.ts`).
const REVIEW_WORK = new Set(["review", "check", "land"]);

const isLanded = (run) => run.outcome === "committed" || run.outcome === "answered";

const optionOf = (option) => (option?._tag === "Some" ? option.value : null);

// A queue row's label is "<project>  <title>", and an epic's "<project>  d/t  <title>".
const titleOf = (label, project) => {
  const prefix = `${project}  `;
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
};
