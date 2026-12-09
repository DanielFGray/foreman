/**
 * When the run loop starts its next tick. Pure, so the arithmetic is tested
 * without a clock; the loop in `service.ts` supplies the times.
 *
 * A signal says the world may have changed. The loop waits for a burst of them
 * to settle (the debounce), then for the minimum gap since the last tick began,
 * then reads. The safety poll is the same loop with no signal: it ticks when
 * nothing else has.
 */

/** A burst never waits longer than this from its first signal, so a steady stream cannot starve a tick. */
export const MAX_BURST_MILLIS = 1000;

/** The times, in epoch milliseconds, of the first and the newest signal of one burst. */
export interface Burst {
  readonly first: number;
  readonly last: number;
}

/**
 * Milliseconds still to wait before the burst may start a tick: the debounce
 * after its newest signal, but not past the cap after its first. Zero means go.
 */
export const burstWait = (burst: Burst, now: number, debounce: number): number =>
  Math.max(0, Math.min(burst.last + debounce, burst.first + MAX_BURST_MILLIS) - now);

/** Milliseconds still to wait so ticks start at least `gap` apart. Zero means go. */
export const gapWait = (previousStart: number, now: number, gap: number): number =>
  Math.max(0, previousStart + gap - now);
