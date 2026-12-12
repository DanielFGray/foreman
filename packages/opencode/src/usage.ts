/**
 * What an opencode process has spent, summed over its sessions. opencode
 * publishes `session.usage.updated` with a session's running totals, so the
 * latest event of each session replaces that session's earlier ones, and a
 * lost event is made good by the next. A subagent runs in a session of its
 * own, which is why the process sums them.
 */
export interface Usage {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costUsd: number;
}

/** The session and its running totals in a `session.usage.updated` payload, or undefined. */
export const sessionUsageOf = (
  payload: unknown,
): { readonly session: string; readonly usage: Usage } | undefined => {
  const data = payload as {
    sessionID?: unknown;
    cost?: unknown;
    tokens?: {
      input?: unknown;
      output?: unknown;
      reasoning?: unknown;
      cache?: { read?: unknown; write?: unknown };
    };
  } | null;
  const tokens = data?.tokens;
  const counts = [
    tokens?.input,
    tokens?.output,
    tokens?.reasoning,
    tokens?.cache?.read,
    tokens?.cache?.write,
    data?.cost,
  ];
  if (typeof data?.sessionID !== "string" || !counts.every(isCount)) return undefined;
  const [input, output, reasoning, cacheRead, cacheWrite, costUsd] = counts as Array<number>;
  return {
    session: data.sessionID,
    usage: { input, output, reasoning, cacheRead, cacheWrite, costUsd } as Usage,
  };
};

/** The sum of these sessions' totals. */
export const totalOf = (sessions: Iterable<Usage>): Usage => {
  const total = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  for (const usage of sessions)
    for (const key of Object.keys(total) as Array<keyof Usage>) total[key] += usage[key];
  return total;
};

/** The arguments of `foreman usage` that report `usage` for `task`. */
export const usageArgs = (task: string, usage: Usage): ReadonlyArray<string> => [
  "usage",
  task,
  "--input",
  String(usage.input),
  "--output",
  String(usage.output),
  "--reasoning",
  String(usage.reasoning),
  "--cache-read",
  String(usage.cacheRead),
  "--cache-write",
  String(usage.cacheWrite),
  "--cost",
  String(usage.costUsd),
];

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
