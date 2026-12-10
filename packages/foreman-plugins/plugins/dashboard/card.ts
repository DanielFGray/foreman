/**
 * The dashboard's cards: one per project, from foreman's factory reading.
 *
 * The rules are the herdr floor's (packages/foreman-herdr/factory/card.js): a status light, the
 * task count, a belt of task counts per step, the counts of what needs the
 * operator, and the RAM the project holds. They are here, pure, so a test can
 * read them without a canvas or a connection.
 */
import type { FactoryBox, FactoryToken } from "foreman/factory-view";
import type { Power } from "foreman/power-view";

/** A project's status light, as a machine on a factory floor shows one. */
export type Light = "alert" | "unbuilt" | "working" | "waiting" | "idle";

/** The states of a task, in the order the herdr floor names them. The first
 * state a step has decides the colour of its count. */
export const STATE_ORDER = [
  "blocked",
  "running",
  "waiting",
  "parked",
  "ended",
  "idle",
  "gone",
] as const;

/** The colour role of a task's state, in the canvas's theme. */
export const STATE_ROLE: Readonly<Record<string, string>> = {
  blocked: "token_blocked",
  running: "token_running",
  waiting: "token_waiting",
  parked: "token_parked",
  ended: "token_ended",
  idle: "token_idle",
  gone: "token_gone",
  landed: "token_landed",
};

/** One step of a project's belt: the tasks at it, and what state they are in. */
export interface Step {
  /** The block's id, or "blocked" for the tasks waiting on others. */
  readonly id: string;
  readonly count: number;
  /** How many of them are in each state. */
  readonly states: Readonly<Record<string, number>>;
  /** The first task at this step, so a click can select it. */
  readonly first: string | null;
  /** The state whose colour the count wears: the first in STATE_ORDER the step has. */
  readonly lead: string | null;
  /** Whether the step holds more tasks than one, so its count stands out. */
  readonly hot: boolean;
}

/** What a project needs the operator for. */
export interface Attention {
  /** Tasks in the "needs you" lane. */
  readonly needsYou: number;
  /** Why the project's pipeline cannot run, and why its tracker did not answer. */
  readonly stuck: number;
}

/**
 * One terminal of a project, as a chip on its card.
 *
 * The chip says only what the power reading knows: which terminal it is, how
 * much it holds, and whether an agent of a task stands in it. A terminal's
 * name and state come from the herdr pane, which the reading does not carry,
 * so the chip does not claim them.
 */
export interface Hand {
  /** The hc address of the terminal. */
  readonly address: string;
  /** The task whose agent it is, or null when a person stands in it. */
  readonly task: string | null;
  /** The RAM it holds, in words ("340M"), or empty when it holds none. */
  readonly ram: string;
  /** The share of the machine's cpu it takes, in words ("12%"), or empty. */
  readonly cpu: string;
}

/** One project, as the dashboard shows it. */
export interface Card {
  readonly project: string;
  readonly light: Light;
  /** Every task the project has. */
  readonly tasks: number;
  /** The steps that hold tasks, in drawing order, blocked first. */
  readonly steps: ReadonlyArray<Step>;
  readonly attention: Attention;
  /** The RAM the project holds, in words ("1.2G"), or empty when there is none. */
  readonly ram: string;
  /** The share of the machine's cpu the project takes, in words ("12%"), or empty. */
  readonly cpu: string;
  /** The project's terminals, as chips. */
  readonly hands: ReadonlyArray<Hand>;
}

/**
 * The status light: `alert` when something waits on the operator, `unbuilt`
 * when the project has no pipeline, `working` while a task runs, `waiting` when
 * tasks wait and none runs, else `idle`.
 */
export const lightOf = (
  tokens: ReadonlyArray<FactoryToken>,
  attention: number,
  unbuilt = false,
): Light => {
  if (attention > 0) return "alert";
  if (unbuilt) return "unbuilt";
  if (tokens.some((token) => token.state === "running")) return "working";
  if (tokens.some((token) => token.state === "waiting")) return "waiting";
  return "idle";
};

/** The colour role a light wears, in the canvas's theme. */
export const LIGHT_ROLE: Readonly<Record<Light, string>> = {
  alert: "status_blocked",
  working: "status_working",
  waiting: "status_idle",
  idle: "muted",
  unbuilt: "muted",
};

/** What a light means, in words, for a reader who cannot see its colour. */
export const LIGHT_TEXT: Readonly<Record<Light, string>> = {
  alert: "Something here needs you.",
  working: "An agent is working.",
  waiting: "Tasks are waiting: for a slot, an approval, or the next step.",
  idle: "Nothing to do.",
  unbuilt: "No pipeline yet: this project takes no task.",
};

/**
 * The belt of a project's steps: the tasks at each block of its drawing, in
 * drawing order, with the blocked tasks first. A drawing the project has not
 * got puts the tasks under the step they name.
 */
export const beltOf = (
  tokens: ReadonlyArray<FactoryToken>,
  blockIds: ReadonlyArray<string> | null,
): ReadonlyArray<Step> => {
  const open = tokens.filter((token) => token.lane !== "blocked" && token.lane !== "landed");
  const byStep = new Map<string, FactoryToken[]>();
  for (const token of open) {
    const name = token.node ?? "queued";
    const here = byStep.get(name);
    if (here === undefined) byStep.set(name, [token]);
    else here.push(token);
  }
  const steps: Array<[string, FactoryToken[]]> = [];
  if (blockIds !== null) {
    const placed = new Set<string>();
    for (const id of blockIds) {
      const here = byStep.get(id) ?? [];
      for (const token of here) placed.add(token.key);
      steps.push([id, here]);
    }
    // The tasks at no block of the drawing queue on the wire, before the
    // drawing's steps.
    const queued = open.filter((token) => !placed.has(token.key));
    if (queued.length > 0) steps.unshift(["queued", queued]);
  } else {
    steps.push(["queued", []]);
    for (const [name, here] of byStep) steps.push([name, here]);
    if (steps[0]![1].length === 0) steps.shift();
  }
  const blocked = tokens.filter((token) => token.lane === "blocked");
  steps.unshift(["blocked", blocked]);
  return steps
    .filter(([, here]) => here.length > 0)
    .map(([id, here]) => {
      const states: Record<string, number> = {};
      for (const token of here) states[token.state] = (states[token.state] ?? 0) + 1;
      const lead = STATE_ORDER.find((state) => states[state]! > 0) ?? null;
      return {
        id,
        count: here.length,
        states,
        first: here[0]?.key ?? null,
        lead,
        hot: here.length > 1,
      };
    });
};

/**
 * The card of a project. `blockIds` are the ids of the blocks of its drawing,
 * in drawing order, or null when the project has no drawing yet. `power` is the
 * reading of what the project holds, or null when there is none.
 */
export const cardOf = (
  box: FactoryBox,
  blockIds: ReadonlyArray<string> | null,
  power: Power | null = null,
): Card => {
  const needsYou = box.tokens.filter((token) => token.lane === "needs-you").length;
  const stuck = box.stopped.length + (box.unreachable === null ? 0 : 1);
  const line = power?.projects.find((one) => one.project === box.project);
  return {
    project: box.project,
    light: lightOf(box.tokens, needsYou + stuck, blockIds !== null && blockIds.length === 0),
    tasks: box.tokens.length,
    steps: beltOf(box.tokens, blockIds),
    attention: { needsYou, stuck },
    ram: line === undefined ? "" : formatBytes(line.pss),
    cpu: line === undefined || line.cpu === null ? "" : `${Math.round(line.cpu)}% cpu`,
    hands: handsOf(power, box.project),
  };
};

/** The RAM a number of bytes is, in words: "340M", "1.2G". */
export const formatBytes = (bytes: number): string => {
  const mib = bytes / (1024 * 1024);
  if (mib >= 1024) return `${(mib / 1024).toFixed(1)}G`;
  if (mib >= 1) return `${Math.round(mib)}M`;
  return `${Math.round(bytes / 1024)}K`;
};

/** How long a number of milliseconds is, in words: "3m", "1h", "" for none. */
export const formatAge = (ms: number | null): string => {
  if (ms === null) return "";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

/**
 * The terminals of a project, as chips.
 *
 * The power reading knows which project holds a terminal and how much it
 * holds. It does not know a terminal's name or its state: the herdr pane
 * knows those, and the reading does not carry them. So the chip says the
 * address and the size, and nothing more.
 */
export const handsOf = (power: Power | null, project: string): ReadonlyArray<Hand> => {
  if (power === null) return [];
  return power.terminals
    .filter((terminal) => terminal.project === project)
    .map((terminal) => ({
      address: terminal.address,
      task: terminal.task,
      ram: terminal.pss > 0 ? formatBytes(terminal.pss) : "",
      cpu: terminal.cpu === null ? "" : `${Math.round(terminal.cpu)}%`,
    }));
};

/** The line the dashboard shows for a card: its name, its light, its steps. */
export const summaryOf = (card: Card): string => {
  const steps = card.steps.map((step) => `${step.count} ${step.id}`).join(" · ");
  const tasks = `${card.tasks} task${card.tasks === 1 ? "" : "s"}`;
  return steps.length > 0 ? `${tasks} · ${steps}` : tasks;
};
