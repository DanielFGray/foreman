/**
 * What the top bar shows, as plain functions of foreman's factory reading and
 * policy: the dispatcher's state, the slots, the step modes, one meter per
 * provider's quota, and the machine-wide heavy queue. The fleet's state and
 * slots tip are the herdr floor's own, shared through `foreman-herdr/chrome-rules`.
 */
import type { FactoryMeter, FactoryView } from "foreman/factory-view";
import { type Policy, STEPS, type StepMode } from "foreman/policy";
import { fleetChip, slotsChip } from "foreman-herdr/chrome-rules";

/** A meter's parts, as the `meter` element takes them. */
export interface MeterParts {
  readonly label: string;
  /** How full, 0 to 1; null when it cannot be read. */
  readonly value: number | null;
  readonly figure: string;
  readonly tip: string;
}

/** The dispatcher's state: its word, the status role of its dot, and the hover text. */
export const fleetState = (view: FactoryView) => {
  const chip = fleetChip(view, "live");
  return {
    text: chip.text as string,
    role: chip.tone === "muted" ? "muted" : `status_${chip.tone}`,
    tip: chip.tip as string,
  };
};

/** Agents running against the slots the policy allows: "2/3". */
export const slotsMeter = (view: FactoryView): MeterParts => ({
  label: "slots",
  value: view.slots > 0 ? Math.min(1, view.running / view.slots) : null,
  figure: `${view.running}/${view.slots}`,
  tip: slotsChip(view).tip,
});

/**
 * One provider's quota: filled to its fullest window, with each window's
 * share beside the track ("6% · 52%") and named in the tip; or why it
 * cannot be read.
 */
export const quotaMeter = (meter: FactoryMeter): MeterParts => {
  if (meter.unreadable !== null)
    return { label: meter.provider, value: null, figure: meter.unreadable, tip: meter.unreadable };
  if (meter.windows.length === 0)
    return { label: meter.provider, value: null, figure: "no usage", tip: "no window reported" };
  return {
    label: meter.provider,
    value: Math.min(1, Math.max(...meter.windows.map((one) => one.usedPercent)) / 100),
    figure: meter.windows.map((one) => `${Math.round(one.usedPercent)}%`).join(" · "),
    tip: meter.windows
      .map(
        (one) =>
          `${one.window} ${Math.round(one.usedPercent)}% used` +
          (one.resetsAt === null ? "" : `, resets ${one.resetsAt}`),
      )
      .join("\n"),
  };
};

/** The heavy queue: slots held against slots, who waits, and each run in the tip. */
export const heavyMeter = (view: FactoryView): MeterParts => {
  const heavy = view.heavy;
  const held = `${heavy.running.length}/${heavy.slots}`;
  return {
    label: "heavy",
    value: heavy.slots > 0 ? Math.min(1, heavy.running.length / heavy.slots) : null,
    figure: heavy.waiting.length === 0 ? held : `${held} · ${heavy.waiting.length} waiting`,
    tip: [
      ...heavy.running.map((run) => `slot ${run.slot}: ${run.label ?? run.command}`),
      ...heavy.waiting.map((run) => `waiting: ${run.label ?? run.command}`),
    ].join("\n"),
  };
};

/** The status role of each step mode: `on` runs, `ask` waits on the operator, `off` stops. */
export const MODE_ROLE = {
  on: "status_done",
  ask: "status_working",
  off: "status_blocked",
} as const satisfies Record<StepMode, string>;

/**
 * One chip per spending step, in pipeline order, coloured by its fleet-wide
 * mode. A project, epic or task may set its own; `foreman policy` lists those.
 */
export const stepChips = (policy: Policy) =>
  STEPS.map((step) => ({
    step,
    mode: policy.default[step],
    role: MODE_ROLE[policy.default[step]],
  }));
