import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import {
  CPU_POINTS,
  attributeOom,
  programName,
  attributePath,
  cpuPercents,
  emptyHistory,
  leftoversOf,
  ownersOf,
  machineCpu,
  parseBtime,
  parseMachineTicks,
  parseLoadavg,
  parseMeminfo,
  parseOomLines,
  parsePressure,
  parseSmapsPss,
  parseStat,
  parseStatmRss,
  pushCpu,
  pushSample,
  rollUp,
  type ProcRow,
} from "./power.ts";

const row = (pid: number, ppid: number, name = `p${pid}`, ticks = 0, start = 1): ProcRow => ({
  pid,
  ppid,
  name,
  ticks,
  start,
});
const table = (...rows: ReadonlyArray<ProcRow>) => new Map(rows.map((found) => [found.pid, found]));

describe("parsers", () => {
  test("stat: a comm with spaces and parentheses does not shift the fields", () => {
    const text = `42 (my (odd) name) S 7 42 42 0 -1 4194304 100 0 0 0 30 12 0 0 20 0 1 0 5555 1000 10 18446744073709551615`;
    expect(parseStat(text)).toEqual(
      Option.some({ pid: 42, ppid: 7, name: "my (odd) name", ticks: 42, start: 5555 }),
    );
  });

  test("stat: a truncated body is none", () => {
    expect(parseStat("42 (x) S 7")).toEqual(Option.none());
    expect(parseStat("")).toEqual(Option.none());
  });

  test("meminfo gives total and available in bytes", () => {
    expect(parseMeminfo("MemTotal: 2000 kB\nMemFree: 1 kB\nMemAvailable: 500 kB\n")).toEqual(
      Option.some({ total: 2000 * 1024, available: 500 * 1024 }),
    );
    expect(parseMeminfo("MemTotal: 2000 kB\n")).toEqual(Option.none());
  });

  test("pressure gives the 10 s averages of some and full", () => {
    const text =
      "some avg10=1.50 avg60=0.16 avg300=0.69 total=1\nfull avg10=0.25 avg60=0.06 avg300=0.37 total=2\n";
    expect(parsePressure(text)).toEqual(Option.some({ some: 1.5, full: 0.25 }));
    expect(parsePressure("garbage")).toEqual(Option.none());
  });

  test("loadavg gives the three averages", () => {
    expect(parseLoadavg("10.47 5.00 1.5 10/3584 2399602\n")).toEqual(
      Option.some({ one: 10.47, five: 5, fifteen: 1.5 }),
    );
  });

  test("smaps_rollup gives the PSS line in bytes, and statm the resident pages", () => {
    expect(parseSmapsPss("00-ff ---p 0 00:00 0 [rollup]\nRss: 2416 kB\nPss: 188 kB\n")).toEqual(
      Option.some(188 * 1024),
    );
    expect(parseSmapsPss("")).toEqual(Option.none());
    expect(parseStatmRss("100 25 0 0 0 0 0\n")).toEqual(Option.some(25 * 4096));
    expect(parseStatmRss("100\n")).toEqual(Option.none());
  });

  test("the machine's CPU is the busy share of the ticks between two readings", () => {
    const before = Option.getOrThrow(
      parseMachineTicks("cpu  100 0 100 700 100 0 0 0 0 0\nbtime 1\n"),
    );
    const now = Option.getOrThrow(parseMachineTicks("cpu  250 0 150 850 150 0 0 0 0 0\nbtime 1\n"));
    expect(before).toEqual({ busy: 200, total: 1000 });
    expect(machineCpu(before, now)).toBeCloseTo(50);
    expect(machineCpu(now, now)).toBeNull();
    expect(parseMachineTicks("intr 1 2\n")).toEqual(Option.none());
  });

  test("btime is read from /proc/stat", () => {
    expect(parseBtime("cpu 1 2 3\nbtime 1796000000\nprocesses 5\n")).toEqual(
      Option.some(1796000000),
    );
  });

  test("OOM kills are read from kernel journal lines, and others are ignored", () => {
    const line = (at: string, message: string) =>
      JSON.stringify({ __REALTIME_TIMESTAMP: at, MESSAGE: message });
    const text = [
      line(
        "1796409960222252",
        "Out of memory: Killed process 2258616 (node) total-vm:40651084kB, anon-rss:3812900kB, file-rss:52kB, shmem-rss:0kB, UID:1000",
      ),
      line("1796409960222253", "something else"),
      "not json",
      line(
        "1796409970000000",
        "Out of memory: Killed process 7 (a (b)) total-vm:1kB, anon-rss:10kB, file-rss:2kB",
      ),
    ].join("\n");
    expect(parseOomLines(text)).toEqual([
      { at: 1796409960222, pid: 2258616, name: "node", bytes: (3812900 + 52) * 1024 },
      { at: 1796409970000, pid: 7, name: "a (b)", bytes: 12 * 1024 },
    ]);
  });
});

describe("ownersOf", () => {
  const procs = table(row(1, 0), row(10, 1), row(11, 10), row(12, 11), row(20, 1), row(21, 20));

  test("each pid goes to its nearest root, so a nested terminal does not double count", () => {
    const owners = ownersOf(procs, [
      { pid: 10, id: "t1" },
      { pid: 11, id: "t2" },
      { pid: 20, id: "t3" },
    ]);
    expect([...owners]).toEqual([
      [10, "t1"],
      [11, "t2"],
      [12, "t2"],
      [20, "t3"],
      [21, "t3"],
    ]);
  });

  test("a root that is no longer running owns nothing; two roots of one terminal agree", () => {
    const owners = ownersOf(procs, [
      { pid: 999, id: "gone" },
      { pid: 20, id: "t3" },
      { pid: 21, id: "t3" },
    ]);
    expect([...owners]).toEqual([
      [20, "t3"],
      [21, "t3"],
    ]);
  });

  test("a parent cycle in a torn read ends the walk", () => {
    expect(ownersOf(table(row(5, 6), row(6, 5)), [{ pid: 1, id: "t" }]).size).toBe(0);
  });
});

describe("attributePath", () => {
  const where = {
    projects: [
      { name: "app", directory: "/work/app" },
      { name: "app-ui", directory: "/work/app/ui" },
    ],
    checkouts: "/data/foreman",
    worktrees: "/home/.herdr/worktrees",
  };

  test("a task worktree names its project and task", () => {
    expect(attributePath("/data/foreman/worktrees/app/ts-1/packages/x", where)).toEqual({
      project: "app",
      task: "ts-1",
    });
  });

  test("a worktree in the shared folder names its project by the checkout's folder, and its task", () => {
    const shared = {
      ...where,
      projects: [{ name: "renamed", directory: "/work/app-repo" }],
    };
    expect(attributePath("/home/.herdr/worktrees/app-repo/foreman-ts-1/src", shared)).toEqual({
      project: "renamed",
      task: "ts-1",
    });
  });

  test("a worktree of an issue task names the issue id, not its slug", () => {
    expect(attributePath("/home/.herdr/worktrees/app/foreman-app-7", where)).toEqual({
      project: "app",
      task: "app#7",
    });
  });

  test("a verify checkout names its project and no task", () => {
    expect(attributePath("/data/foreman/verify/app", where)).toEqual({
      project: "app",
      task: null,
    });
  });

  test("a checkout is held by the deepest project directory that contains the path", () => {
    expect(attributePath("/work/app/ui/src", where)).toEqual({ project: "app-ui", task: null });
    expect(attributePath("/work/app", where)).toEqual({ project: "app", task: null });
    expect(attributePath("/work/application", where)).toBeNull();
    expect(attributePath("/elsewhere", where)).toBeNull();
  });
});

describe("cpuPercents", () => {
  test("is the ticks used per second of wall time, 100 for one busy core", () => {
    const before = new Map([[10, { ticks: 100, start: 1 }]]);
    const now = table(row(10, 1, "a", 250, 1));
    expect(cpuPercents(before, now, 2000, 100).get(10)).toBeCloseTo(75);
  });

  test("a reused pid (another start time) and a new pid have no figure", () => {
    const before = new Map([[10, { ticks: 100, start: 1 }]]);
    const now = table(row(10, 1, "a", 250, 9), row(11, 1, "b", 5, 1));
    expect(cpuPercents(before, now, 2000, 100).size).toBe(0);
  });
});

describe("rollUp", () => {
  const procs = table(
    row(10, 1, "claude"),
    row(11, 10, "bun"),
    row(12, 11, "tsc"),
    row(13, 10, "git"),
    row(20, 1, "zsh"),
    row(50, 1, "bun --watch"),
  );
  const owners = ownersOf(procs, [
    { pid: 10, id: "t1" },
    { pid: 20, id: "t2" },
  ]);
  const pss = new Map([
    [10, 100],
    [11, 200],
    [12, 5000],
    [13, 1],
    [20, 10],
    [50, 3500],
  ]);
  const cpu = new Map([
    [10, 5],
    [12, 90],
  ]);
  const worktree = "/data/worktrees/app/ts-1";

  test("counts each process once into its terminal, task and project", () => {
    const power = rollUp({
      terminals: [
        { address: "t1", task: "ts-1", project: "app" },
        { address: "t2", task: null, project: "app" },
      ],
      owners,
      table: procs,
      pss,
      cpu,
      leftovers: [{ pid: 50, cwd: worktree, project: "app", task: "ts-1", kind: "running" }],
      btime: 1000,
      hz: 100,
    });
    expect(power.terminals).toEqual([
      {
        address: "t1",
        task: "ts-1",
        project: "app",
        pss: 5301,
        cpu: 95,
        processes: 4,
        top: [
          { pid: 12, name: "tsc", pss: 5000 },
          { pid: 11, name: "bun", pss: 200 },
          { pid: 10, name: "claude", pss: 100 },
        ],
      },
      {
        address: "t2",
        task: null,
        project: "app",
        pss: 10,
        cpu: 0,
        processes: 1,
        top: [{ pid: 20, name: "zsh", pss: 10 }],
      },
    ]);
    expect(power.projects).toEqual([{ project: "app", pss: 5301 + 10 + 3500, cpu: 95 }]);
    expect(power.tasks).toEqual([{ task: "ts-1", project: "app", pss: 5301 + 3500, cpu: 95 }]);
    // Started 1 s after boot: epoch seconds of boot plus the start ticks over hz.
    expect(power.leftovers).toEqual([
      {
        pid: 50,
        name: "bun --watch",
        cwd: worktree,
        pss: 3500,
        project: "app",
        task: "ts-1",
        kind: "running",
        since: 1000 * 1000 + 10,
      },
    ]);
  });

  test("with no previous sample the CPU is unknown, not zero", () => {
    const power = rollUp({
      terminals: [{ address: "t2", task: null, project: null }],
      owners,
      table: procs,
      pss,
      cpu: null,
      leftovers: [],
      btime: null,
      hz: 100,
    });
    expect(power.terminals[0]?.cpu).toBeNull();
    expect(power.projects).toEqual([]);
  });
});

describe("leftoversOf", () => {
  const procs = table(
    row(10, 1),
    row(11, 10),
    row(50, 1, "bun"),
    row(51, 50, "tsc"),
    row(60, 1),
    row(70, 1),
  );
  const owners = ownersOf(procs, [{ pid: 10, id: "t1" }]);
  const where = {
    projects: [{ name: "app", directory: "/work/app" }],
    checkouts: "/data",
    worktrees: "/wt",
  };

  test("keeps processes outside every terminal whose cwd is under a project or worktree", () => {
    const cwds = new Map([
      [11, "/work/app"],
      [50, "/data/worktrees/app/ts-1"],
      [51, "/data/worktrees/app/ts-1"],
      [60, "/home/x"],
    ]);
    expect(leftoversOf(procs, owners, cwds, where, new Set([70]))).toEqual([
      { pid: 50, cwd: "/data/worktrees/app/ts-1", project: "app", task: "ts-1", kind: "running" },
      { pid: 51, cwd: "/data/worktrees/app/ts-1", project: "app", task: "ts-1", kind: "running" },
    ]);
  });

  test("a process whose folder was removed is an orphan, attributed to the folder it had", () => {
    const cwds = new Map([[60, "/data/worktrees/app/ts-1 (deleted)"]]);
    expect(leftoversOf(procs, owners, cwds, where, new Set())).toEqual([
      { pid: 60, cwd: "/data/worktrees/app/ts-1", project: "app", task: "ts-1", kind: "orphan" },
    ]);
  });

  test("a heavy run and its children are heavy, even when their folder was removed", () => {
    const cwds = new Map([
      [50, "/data/worktrees/app/ts-1"],
      [51, "/data/worktrees/app/ts-1 (deleted)"],
      [60, "/data/worktrees/app/ts-2"],
    ]);
    expect(
      leftoversOf(procs, owners, cwds, where, new Set(), [50]).map(({ pid, kind }) => [pid, kind]),
    ).toEqual([
      [50, "heavy"],
      [51, "heavy"],
      [60, "running"],
    ]);
  });

  test("skips the reader's own process tree", () => {
    const cwds = new Map([
      [50, "/work/app"],
      [51, "/work/app"],
    ]);
    expect(leftoversOf(procs, owners, cwds, where, new Set([50, 51]))).toEqual([]);
  });
});

describe("history", () => {
  const sample = (at: number, used: number) => ({ at, used, some: used / 10, full: 0 });

  test("samples in one step average into one point, and a new step starts a point", () => {
    let history = emptyHistory([5000, 60000], 60);
    history = pushSample(history, sample(1000, 100));
    history = pushSample(history, sample(2000, 200));
    history = pushSample(history, sample(6000, 400));
    const [fast, slow] = history.map((level) => level.points.map((p) => [p.at, p.used]));
    expect(fast).toEqual([
      [2000, 150],
      [6000, 400],
    ]);
    expect(slow).toEqual([[6000, 700 / 3]]);
  });

  test("a level keeps only its newest points", () => {
    let history = emptyHistory([1000], 3);
    for (let at = 0; at < 6000; at += 1000) history = pushSample(history, sample(at, at));
    expect(history[0]?.points.map((p) => p.used)).toEqual([3000, 4000, 5000]);
  });
});

describe("cpuHistory", () => {
  test("a reading with CPU adds one point; a reading without it adds none", () => {
    expect(pushCpu([], null)).toEqual([]);
    expect(pushCpu([10], 40)).toEqual([10, 40]);
    expect(pushCpu([10], null)).toEqual([10]);
  });

  test("the history keeps only its newest CPU_POINTS points", () => {
    const full = Array.from({ length: CPU_POINTS }, (_, i) => i);
    const next = pushCpu(full, 99);
    expect(next).toHaveLength(CPU_POINTS);
    expect(next.at(-1)).toBe(99);
    expect(next[0]).toBe(1);
  });
});

describe("attributeOom", () => {
  const seen = new Map([
    [7, { name: "node", project: "app", task: "ts-1", terminal: "t1" as string | null }],
  ]);

  test("a kill of a process seen earlier takes its project and task", () => {
    expect(attributeOom([{ at: 5, pid: 7, name: "node", bytes: 9 }], seen)).toEqual([
      {
        at: 5,
        pid: 7,
        name: "node",
        bytes: 9,
        project: "app",
        task: "ts-1",
        terminal: "t1",
        how: "seen",
      },
    ]);
  });

  test("a pid seen under another name, or never seen, is attributed to nothing", () => {
    const events = attributeOom(
      [
        { at: 5, pid: 7, name: "other", bytes: null },
        { at: 6, pid: 8, name: "node", bytes: null },
      ],
      seen,
    );
    expect(events.map((event) => [event.how, event.project, event.task, event.terminal])).toEqual([
      ["name only", null, null, null],
      ["name only", null, null, null],
    ]);
  });
});

describe("programName", () => {
  test("a program started from a versioned path is named by its folder, not its version", () => {
    expect(programName("/opt/tools/claude/versions/2.1.337\0--resume\0abc\0", "2.1.337")).toBe(
      "claude",
    );
  });

  test("a bare command word names itself, and a path its file", () => {
    expect(programName("claude\0bg-pty-host\0", "2.1.337")).toBe("claude");
    expect(programName("/usr/bin/zsh\0", "zsh")).toBe("zsh");
    expect(programName("/usr/bin/python3.12\0x.py\0", "python3.12")).toBe("python3.12");
  });

  test("an empty command line keeps the kernel name", () => {
    expect(programName("", "kworker/0:1")).toBe("kworker/0:1");
  });
});
