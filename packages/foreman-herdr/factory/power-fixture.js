// A `Power` value for the power panel's tests and its headless check:
// a 15 GiB host under pressure, five terminals, a 3.5 GiB `bun --watch` left
// in a task worktree and a 5 GiB `tsc` in a task's verify run.
// `packages/foreman/src/power-view.test.ts` decodes it against the Schema and checks that its
// totals add up, so it keeps to the Schema and to those sums.
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export const POWER_NOW = 1796700000000;

// Used memory and pressure ramp up over the hour and spike in the last
// minutes, one point per step of each level, oldest first.
const level = (stepMs, count) => ({
  stepMs,
  points: Array.from({ length: count }, (_, index) => {
    const age = count - 1 - index;
    const heat = Math.max(0, 1 - (age * stepMs) / 3_600_000);
    const spike = age * stepMs < 300_000 ? 1 : 0;
    return {
      at: POWER_NOW - age * stepMs,
      used: Math.round((9 + 4.7 * heat) * GiB),
      some: Math.round((1.2 + 15 * heat * spike) * 100) / 100,
      full: Math.round((0.2 + 5 * heat * spike) * 100) / 100,
    };
  }),
});

export const POWER = {
  machine: {
    total: 15 * GiB,
    psi: { some: 18.4, full: 6.2 },
    load: { one: 9.8, five: 8.1, fifteen: 6.4 },
    cpu: 42.4,
    cpuHistory: [12, 30, 8, 55, 71, 80, 64, 42.4],
  },
  terminals: [
    {
      address: "t371",
      task: "ts-ed85e7",
      project: "foreman",
      pss: 6200 * MiB,
      cpu: 310.5,
      processes: 14,
      top: [
        { pid: 481220, name: "tsc", pss: 5000 * MiB },
        { pid: 481002, name: "claude", pss: 620 * MiB },
        { pid: 481190, name: "bun", pss: 410 * MiB },
      ],
    },
    {
      address: "t2c3",
      task: null,
      project: "foreman",
      pss: 1500 * MiB,
      cpu: 4.2,
      processes: 9,
      top: [
        { pid: 2988577, name: "claude", pss: 1100 * MiB },
        { pid: 2988901, name: "node", pss: 300 * MiB },
        { pid: 2135, name: "zsh", pss: 6 * MiB },
      ],
    },
    {
      address: "t37f",
      task: "ts-b2c4d1",
      project: "app",
      pss: 1100 * MiB,
      cpu: 22.7,
      processes: 6,
      top: [
        { pid: 3011450, name: "claude", pss: 700 * MiB },
        { pid: 3011788, name: "bun", pss: 380 * MiB },
        { pid: 3011790, name: "git", pss: 4 * MiB },
      ],
    },
    {
      address: "t1sm",
      task: null,
      project: "app",
      pss: 150 * MiB,
      cpu: 0.3,
      processes: 2,
      top: [
        { pid: 7120, name: "nvim", pss: 140 * MiB },
        { pid: 7001, name: "zsh", pss: 8 * MiB },
      ],
    },
    {
      address: "t4s",
      task: null,
      project: null,
      pss: 90 * MiB,
      cpu: 0,
      processes: 1,
      top: [{ pid: 1068, name: "zsh", pss: 90 * MiB }],
    },
  ],
  projects: [
    { project: "foreman", pss: 11200 * MiB, cpu: 314.7 },
    { project: "app", pss: 1250 * MiB, cpu: 23 },
  ],
  tasks: [
    { task: "ts-ed85e7", project: "foreman", pss: 6200 * MiB, cpu: 310.5 },
    { task: "ts-9f01aa", project: "foreman", pss: 3500 * MiB, cpu: 0 },
    { task: "ts-b2c4d1", project: "app", pss: 1100 * MiB, cpu: 22.7 },
  ],
  leftovers: [
    {
      pid: 455310,
      name: "bun",
      cwd: "/data/foreman/worktrees/foreman/ts-9f01aa/packages/foreman",
      pss: 3500 * MiB,
      project: "foreman",
      task: "ts-9f01aa",
      kind: "orphan",
      since: POWER_NOW - 2 * 3_600_000,
    },
  ],
  history: [level(5_000, 60), level(60_000, 60), level(600_000, 36), level(3_600_000, 8)],
  kills: [
    {
      at: POWER_NOW - 25 * 60_000,
      pid: 912233,
      name: "node",
      bytes: 3812952 * 1024,
      project: "foreman",
      task: "ts-77e0aa",
      terminal: "t3aa",
      how: "seen",
    },
    {
      at: POWER_NOW - 52 * 60_000,
      pid: 905551,
      name: "baloo_file_extr",
      bytes: 901112 * 1024,
      project: null,
      task: null,
      terminal: null,
      how: "name only",
    },
  ],
};
