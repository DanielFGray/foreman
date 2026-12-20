// RAM as power: what the `power` reading (`packages/foreman/src/power-view.ts`) says, as the
// small values the floor and the window bar draw (badges, the machine meter,
// the power panel) and the rules that grade them. Pure, so `bun test` runs it.

const KiB = 1024;
const MiB = KiB ** 2;
const GiB = KiB ** 3;

// Share of the machine's RAM at which a badge turns warm and then hot; below
// the first it stays quiet so only real consumers draw the eye.
export const WARM_SHARE = 0.1;
export const HOT_SHARE = 0.25;
// Share at which one task or line is a hog worth a finding: it leaves the rest
// of the machine under 70%.
export const HOG_SHARE = 0.3;
// Memory pressure (percent of the last 10 s): `some` is brownout, `full`
// blackout. The kernel's own guidance treats a few percent of `some` as
// noise and sustained double digits as thrashing.
export const BROWNOUT_SOME = 10;
export const BLACKOUT_FULL = 5;
// The sparkline's bars: the tallest is SPARK_HEIGHT pixels, and a CPU share at
// CPU_WARN or more is drawn warm, as herdr-dfg's status bar does.
export const CPU_WARN = 75;
export const SPARK_HEIGHT = 11;
// A leftover under this size is a shell or an editor helper, not worth an
// operator's click; it is counted, not listed.
export const LEFTOVER_MIN_BYTES = 256 * MiB;

// The one place a size becomes text: "900B", "12K", "340M", "1.2G", "15G".
// Units are spelled out ("340 MB", "25 min") because the short forms collide
// on a chip: "12m 123M" read as one unit twice.
export const formatBytes = (bytes) => {
  const whole = (value, unit) => `${Math.round(value)} ${unit}`;
  const giga = (value) => `${value.toFixed(1).replace(/\.0$/, "")} GB`;
  if (bytes < KiB) return whole(bytes, "B");
  if (Math.round(bytes / KiB) < 1024) return whole(bytes / KiB, "KB");
  if (Math.round(bytes / MiB) < 1024) return whole(bytes / MiB, "MB");
  return giga(bytes / GiB);
};

export const formatAge = (ms) => {
  if (ms < 60_000) return `${Math.floor(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < 24 * 3_600_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.floor(ms / (24 * 3_600_000))} d`;
};

export const toneOf = (share) =>
  share >= HOT_SHARE ? "hot" : share >= WARM_SHARE ? "warm" : "quiet";

export const gridState = (psi) => {
  if (psi === null || psi === undefined) return "ok";
  if (psi.full >= BLACKOUT_FULL) return "blackout";
  if (psi.some >= BROWNOUT_SOME) return "brownout";
  return "ok";
};

// What a step of the history graph is called.
export const levelName = (stepMs) =>
  stepMs < 60_000
    ? `${stepMs / 1000}s`
    : stepMs < 3_600_000
      ? `${stepMs / 60_000}m`
      : `${stepMs / 3_600_000}h`;

// `{ lines, tasks, terminals }`: Maps from project, task and terminal address
// to `{ pss, text, tone, tip }`; the tip is what a hover shows.
export const powerBadges = (power) => {
  const total = power.machine.total;
  const badge = (pss, tip) => ({ pss, text: formatBytes(pss), tone: toneOf(pss / total), tip });
  const byTerminal = (match) => power.terminals.filter(match);
  const byLeftover = (match) => power.leftovers.filter(match);
  const entries = (rows, key, terminals, leftovers) =>
    new Map(
      rows.map((row) => [
        row[key],
        badge(
          row.pss,
          [
            `${row[key]}  ${formatBytes(row.pss)}`,
            ...terminals(row).flatMap((one) => terminalTip(one)),
            ...leftovers(row).map(leftoverTip),
          ].join("\n"),
        ),
      ]),
    );
  return {
    lines: entries(
      power.projects,
      "project",
      (row) => byTerminal((one) => one.project === row.project),
      (row) => byLeftover((one) => one.project === row.project),
    ),
    tasks: entries(
      power.tasks,
      "task",
      (row) => byTerminal((one) => one.task === row.task),
      (row) => byLeftover((one) => one.task === row.task),
    ),
    terminals: new Map(
      power.terminals.map((one) => [one.address, badge(one.pss, terminalTip(one).join("\n"))]),
    ),
  };
};

const terminalTip = (terminal) => [
  `${terminal.address}  ${formatBytes(terminal.pss)}  cpu ${terminal.cpu === null ? "?" : `${Math.round(terminal.cpu)}%`}`,
  ...terminal.top.map((one) => `  ${one.name}  ${formatBytes(one.pss)}`),
];

const leftoverTip = (one) => `  leftover ${one.name}  ${formatBytes(one.pss)}`;

// One sparkline bar per CPU point: height in pixels, and whether it is warm.
// A point is at least one pixel tall so an idle reading still shows.
export const sparkBars = (history) =>
  history.map((share) => ({
    height: Math.max(1, (SPARK_HEIGHT * share) / 100),
    warm: share >= CPU_WARN,
  }));

// The machine meter in the window bar: the machine's CPU and its sparkline,
// RAM used against total, the grid state from memory pressure, the 1-minute
// load, and a tooltip that says each in words. `machine` and `available` are
// the `Hud` stream's. Null when nothing says what is used.
export const meterOf = (machine, available) => {
  if (machine === null || available === null) return null;
  const { total, psi, load, cpu } = machine;
  // A reading from a daemon started before cpuHistory existed has none; the
  // bar then draws no sparkline rather than throwing.
  const history = machine.cpuHistory ?? [];
  const used = total - available;
  const share = total > 0 ? used / total : 0;
  const state = gridState(psi);
  const text = `${formatBytes(used)}/${formatBytes(total)}`;
  const cpuText = cpu === null || cpu === undefined ? "cpu ?" : `cpu ${Math.round(cpu)}%`;
  return {
    used,
    total,
    share,
    text,
    state,
    cpu: cpuText,
    history,
    load: load === null ? null : `load ${load.one.toFixed(2)}`,
    tip: [
      `${cpuText} of all cores since the last reading`,
      `RAM ${text} used (${Math.round(share * 100)}%)`,
      psi === null
        ? "no memory pressure reading"
        : `memory pressure some ${psi.some}%, full ${psi.full}%: ${state}`,
      load === null ? "no load reading" : `load ${load.one} ${load.five} ${load.fifteen} (1, 5, 15 min)`,
    ].join("\n"),
  };
};

// The leftovers worth an operator's click, biggest first.
export const bigLeftovers = (power) =>
  power.leftovers.filter((one) => one.pss >= LEFTOVER_MIN_BYTES).sort((a, b) => b.pss - a.pss);

// What the power panel lists: consumers ranked biggest first, leftovers over
// the minimum (the rest counted in `hidden`), and the recent kills.
export const panelOf = (power, now) => {
  const total = power.machine.total;
  const row = (name, pss, cpu, extra = {}) => ({
    name,
    pss,
    cpu,
    text: formatBytes(pss),
    share: total > 0 ? pss / total : 0,
    tone: toneOf(total > 0 ? pss / total : 0),
    ...extra,
  });
  const ranked = (rows) => [...rows].sort((a, b) => b.pss - a.pss);
  const big = bigLeftovers(power);
  return {
    lines: ranked(power.projects).map((one) => row(one.project, one.pss, one.cpu)),
    tasks: ranked(power.tasks).map((one) =>
      row(one.task, one.pss, one.cpu, { project: one.project }),
    ),
    terminals: ranked(power.terminals).map((one) =>
      row(one.address, one.pss, one.cpu, {
        task: one.task,
        project: one.project,
        processes: one.processes,
        top: one.top.map((proc) => ({
          name: proc.name,
          pss: proc.pss,
          text: formatBytes(proc.pss),
        })),
      }),
    ),
    leftovers: big.map((one) => ({
      pid: one.pid,
      name: one.name,
      pss: one.pss,
      text: formatBytes(one.pss),
      where: one.task ?? one.project ?? one.cwd,
      cwd: one.cwd,
      age: one.since === null ? "" : formatAge(now - one.since),
    })),
    hidden: power.leftovers.length - big.length,
    kills:
      power.kills === null
        ? null
        : power.kills.map((kill) => ({
            pid: kill.pid,
            name: kill.name,
            line: killLine(kill, now),
          })),
  };
};

export const killLine = (kill, now) =>
  [
    kill.bytes === null ? kill.name : `${kill.name} ${formatBytes(kill.bytes)}`,
    kill.task ?? kill.project ?? "owner unknown",
    `${formatAge(now - kill.at)} ago`,
  ].join(", ");

// A signal for a leftover, sent only while the pid still has the name it was
// read with: a pid the kernel reused for another program is left alone
// (exit 3). `sh -c` positional arguments carry the values, never the script.
export const killCommand = (leftover) => [
  "sh",
  [
    "-c",
    'if [ "$(cat /proc/$1/comm 2>/dev/null)" = "$2" ]; then kill "$1"; else exit 3; fi',
    "sh",
    String(leftover.pid),
    leftover.name,
  ],
];
