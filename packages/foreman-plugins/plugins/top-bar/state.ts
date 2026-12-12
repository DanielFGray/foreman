/**
 * What the top bar says, as plain functions of foreman's factory reading: the
 * dispatcher's state, the slots, the step modes, one line per account's quota
 * meter, and the machine-wide heavy queue. The fleet's state and slots text are the herdr
 * floor's own, shared through `foreman-herdr/chrome-rules`.
 */
import type { FactoryMeter, FactoryView } from "foreman/factory-view";
import { type Policy, STEPS } from "foreman/policy";
import { fleetChip, slotsChip } from "foreman-herdr/chrome-rules";

/** The dispatcher's state as the bar names it. */
export const fleetText = (view: FactoryView): { text: string; tip: string } =>
  fleetChip(view, "live");

/** "2 running / 3 slots". */
export const slotsText = (view: FactoryView): string => slotsChip(view).text;

/** One account's meter: "anthropic subscription 5h 42% · 7d 12%", or why it cannot be read. */
export const meterText = (meter: FactoryMeter): string => {
  if (meter.unreadable !== null) return `${meter.account}: ${meter.unreadable}`;
  if (meter.windows.length === 0) return `${meter.account}: no usage`;
  return `${meter.account} ${meter.windows
    .map((one) => `${one.window} ${Math.round(one.usedPercent)}%`)
    .join(" · ")}`;
};

/** The heavy queue: slots held against slots, and who waits. */
export const heavyText = (view: FactoryView): string => {
  const heavy = view.heavy;
  const base = `heavy ${heavy.running.length}/${heavy.slots}`;
  return heavy.waiting.length === 0 ? base : `${base} · ${heavy.waiting.length} waiting`;
};

/** The heavy queue's runs, for the hover: what holds a slot, then who waits. */
export const heavyTip = (view: FactoryView): ReadonlyArray<string> => [
  ...view.heavy.running.map((run) => `slot ${run.slot}: ${run.label ?? run.command}`),
  ...view.heavy.waiting.map((run) => `waiting: ${run.label ?? run.command}`),
];

/**
 * The fleet-wide mode of each spending step, in pipeline order: "author on ·
 * climb off · …". A project, epic or task may set its own; `foreman policy`
 * lists those.
 */
export const stepModesText = (policy: Policy): string =>
  STEPS.map((step) => `${step} ${policy.default[step]}`).join(" · ");
