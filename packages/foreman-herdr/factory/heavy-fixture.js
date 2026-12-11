// A `HeavyView` (`packages/foreman/src/heavy-view.ts`) for the floor's heavy machine tests and
// its headless check. `packages/foreman/src/heavy.test.ts` decodes it, so it keeps to the Schema.
const GIB = 2 ** 30;

export const HEAVY = {
  slots: 2,
  running: [
    {
      slot: 0,
      pid: 41022,
      cwd: "/work/app",
      command: "scripts/verify",
      label: "gate",
      since: "2026-12-08T10:02:11.000Z",
    },
    {
      slot: 1,
      pid: 41377,
      cwd: "/work/lib/.worktrees/ts-0a1b2c",
      command: "bun run test",
      label: null,
      since: "2026-12-08T10:05:40.000Z",
    },
  ],
  waiting: [
    {
      pid: 41890,
      cwd: "/work/app",
      command: "scripts/verify",
      label: null,
      since: "2026-12-08T10:06:02.000Z",
    },
  ],
  commands: [
    {
      command: "scripts/verify",
      project: "app",
      runs: 14,
      p50Minutes: 8.2,
      maxPeakBytes: 5.1 * GIB,
      lastExit: 0,
      lastAt: "2026-12-08T09:48:30.000Z",
    },
    {
      command: "bun run test",
      project: "lib",
      runs: 3,
      p50Minutes: 2.4,
      maxPeakBytes: null,
      lastExit: 1,
      lastAt: "2026-12-08T09:12:00.000Z",
    },
  ],
};
