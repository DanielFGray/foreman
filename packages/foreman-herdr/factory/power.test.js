import { describe, expect, test } from "bun:test";
import { POWER, POWER_NOW } from "./power-fixture.js";
import {
  LEFTOVER_MIN_BYTES,
  formatAge,
  formatBytes,
  gridState,
  killCommand,
  killLine,
  levelName,
  meterOf,
  panelOf,
  powerBadges,
  sparkBars,
  toneOf,
} from "./power.js";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe("formatBytes", () => {
  test("one short figure per size, with the unit's letter and no trailing .0", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(12 * 1024)).toBe("12 KB");
    expect(formatBytes(340 * MiB)).toBe("340 MB");
    expect(formatBytes(1.24 * GiB)).toBe("1.2 GB");
    expect(formatBytes(15 * GiB)).toBe("15 GB");
    expect(formatBytes(1023.9 * MiB)).toBe("1 GB");
  });
});

describe("formatAge", () => {
  test("seconds, minutes, hours, days", () => {
    expect(formatAge(30_000)).toBe("30 s");
    expect(formatAge(25 * 60_000)).toBe("25 min");
    expect(formatAge(2 * 3_600_000)).toBe("2 h");
    expect(formatAge(50 * 3_600_000)).toBe("2 d");
  });
});

describe("toneOf", () => {
  test("quiet below a tenth of the machine, warm to a quarter, hot above", () => {
    expect(toneOf(0.05)).toBe("quiet");
    expect(toneOf(0.1)).toBe("warm");
    expect(toneOf(0.24)).toBe("warm");
    expect(toneOf(0.25)).toBe("hot");
  });
});

describe("powerBadges", () => {
  const badges = powerBadges(POWER);

  test("a badge for each line, task and terminal, keyed by its name", () => {
    expect([...badges.lines.keys()]).toEqual(["foreman", "app"]);
    expect([...badges.tasks.keys()]).toEqual(["ts-ed85e7", "ts-9f01aa", "ts-b2c4d1"]);
    expect([...badges.terminals.keys()]).toEqual(["t371", "t2c3", "t37f", "t1sm", "t4s"]);
  });

  test("the text is the formatted size and the tone follows the share of the machine", () => {
    expect(badges.lines.get("foreman")).toMatchObject({ text: "10.9 GB", tone: "hot" });
    expect(badges.tasks.get("ts-b2c4d1")).toMatchObject({ text: "1.1 GB", tone: "quiet" });
    expect(badges.tasks.get("ts-9f01aa").tone).toBe("warm");
    expect(badges.terminals.get("t2c3")).toMatchObject({ text: "1.5 GB", tone: "quiet" });
  });

  test("a terminal's tip lists its CPU and top processes, biggest first", () => {
    expect(badges.terminals.get("t371").tip.split("\n")).toEqual([
      "t371  6.1 GB  cpu 311%",
      "  tsc  4.9 GB",
      "  claude  620 MB",
      "  bun  410 MB",
    ]);
  });

  test("a task's tip adds the leftovers in its worktree", () => {
    const tip = badges.tasks.get("ts-9f01aa").tip;
    expect(tip).toContain("leftover");
    expect(tip).toContain("bun  3.4 GB");
  });

  test("a null CPU reads as unknown", () => {
    const power = { ...POWER, terminals: [{ ...POWER.terminals[0], cpu: null }] };
    expect(powerBadges(power).terminals.get("t371").tip).toContain("cpu ?");
  });
});

describe("gridState", () => {
  test("ok, brownout when some stalls pass the line, blackout when full does", () => {
    expect(gridState({ some: 2, full: 0 })).toBe("ok");
    expect(gridState({ some: 12, full: 1 })).toBe("brownout");
    expect(gridState({ some: 30, full: 6 })).toBe("blackout");
    expect(gridState(null)).toBe("ok");
  });
});

describe("meterOf", () => {
  const MACHINE = POWER.machine;

  test("used is the total less what is available; the state follows the pressure", () => {
    const meter = meterOf(MACHINE, 2 * GiB);
    expect(meter).toMatchObject({
      used: 13 * GiB,
      total: 15 * GiB,
      text: "13 GB/15 GB",
      state: "blackout",
    });
    expect(meter.share).toBeCloseTo(13 / 15);
  });

  test("the machine's CPU and its load ride along, and the tooltip says each in words", () => {
    const meter = meterOf(MACHINE, 2 * GiB);
    expect(meter).toMatchObject({ cpu: "cpu 42%", load: "load 9.80" });
    expect(meter.tip.split("\n")).toEqual([
      "cpu 42% of all cores since the last reading",
      "RAM 13 GB/15 GB used (87%)",
      `memory pressure some ${MACHINE.psi.some}%, full ${MACHINE.psi.full}%: blackout`,
      "load 9.8 8.1 6.4 (1, 5, 15 min)",
    ]);
    const blank = meterOf({ ...MACHINE, cpu: null, load: null, psi: null }, 2 * GiB);
    expect(blank).toMatchObject({ cpu: "cpu ?", load: null, state: "ok" });
    expect(blank.tip).toContain("no load reading");
    expect(blank.tip).toContain("no memory pressure reading");
  });

  test("the CPU history rides along for the sparkline; none is given as an empty list", () => {
    expect(meterOf(MACHINE, 2 * GiB).history).toEqual(MACHINE.cpuHistory);
    expect(meterOf({ ...MACHINE, cpuHistory: [] }, 2 * GiB).history).toEqual([]);
  });

  test("a reading with no cpuHistory field (a daemon older than the field) draws no sparkline and does not throw", () => {
    const bare = { total: MACHINE.total, psi: MACHINE.psi, load: MACHINE.load, cpu: MACHINE.cpu };
    const meter = meterOf(bare, 2 * GiB);
    expect(meter.history).toEqual([]);
    expect(sparkBars(meter.history)).toEqual([]);
  });

  test("with no machine or no available figure there is no meter", () => {
    expect(meterOf(MACHINE, null)).toBeNull();
    expect(meterOf(null, 1)).toBeNull();
  });
});

describe("sparkBars", () => {
  test("each CPU point is a bar as tall as its share, at least one pixel, warm from 75%", () => {
    expect(sparkBars([0, 50, 100])).toEqual([
      { height: 1, warm: false },
      { height: 5.5, warm: false },
      { height: 11, warm: true },
    ]);
    expect(sparkBars([74.9, 75])[1].warm).toBe(true);
  });
});

describe("panelOf", () => {
  const panel = panelOf(POWER, POWER_NOW);

  test("consumers are ranked biggest first with their share", () => {
    expect(panel.lines.map((row) => row.name)).toEqual(["foreman", "app"]);
    expect(panel.tasks.map((row) => row.name)).toEqual(["ts-ed85e7", "ts-9f01aa", "ts-b2c4d1"]);
    expect(panel.terminals[0]).toMatchObject({ name: "t371", task: "ts-ed85e7", text: "6.1 GB" });
    expect(panel.terminals[0].top.map((one) => one.name)).toEqual(["tsc", "claude", "bun"]);
  });

  test("leftovers under the minimum are counted, not listed", () => {
    const small = { ...POWER.leftovers[0], pid: 1, pss: LEFTOVER_MIN_BYTES - 1 };
    const big = { ...POWER.leftovers[0], pid: 2, pss: LEFTOVER_MIN_BYTES };
    const bigger = { ...POWER.leftovers[0], pid: 3, pss: LEFTOVER_MIN_BYTES * 2 };
    const found = panelOf({ ...POWER, leftovers: [small, big, bigger] }, POWER_NOW);
    expect(found.leftovers.map((one) => one.pid)).toEqual([3, 2]);
    expect(found.hidden).toBe(1);
  });

  test("a leftover row says where it runs and for how long", () => {
    expect(panel.leftovers[0]).toMatchObject({
      pid: 455310,
      text: "3.4 GB",
      where: "ts-9f01aa",
      age: "2 h",
    });
  });

  test("kills are listed newest first; a name-only kill says its owner is unknown", () => {
    expect(panel.kills.map((kill) => kill.name)).toEqual(["node", "baloo_file_extr"]);
    expect(panel.kills[0].line).toBe("node 3.6 GB, ts-77e0aa, 25 min ago");
    expect(panel.kills[1].line).toBe("baloo_file_extr 880 MB, owner unknown, 52 min ago");
  });

  test("kills are null when the kernel log was unreadable", () => {
    expect(panelOf({ ...POWER, kills: null }, POWER_NOW).kills).toBeNull();
  });
});

describe("killLine", () => {
  test("a kill with no size gives only its name, project and age", () => {
    const kill = {
      at: POWER_NOW - 60_000,
      name: "x",
      bytes: null,
      project: "p",
      task: null,
      how: "seen",
    };
    expect(killLine(kill, POWER_NOW)).toBe("x, p, 1 min ago");
  });
});

describe("levelName", () => {
  test("names a step in its own unit", () => {
    expect([5_000, 60_000, 600_000, 3_600_000].map(levelName)).toEqual(["5s", "1m", "10m", "1h"]);
  });
});

describe("killCommand", () => {
  test("signals the pid only while it still carries the name it was read with", () => {
    const [command, args] = killCommand({ pid: 455310, name: "bun" });
    expect(command).toBe("sh");
    expect(args.slice(-3)).toEqual(["sh", "455310", "bun"]);
    expect(args[1]).toContain("/proc/$1/comm");
  });
});
