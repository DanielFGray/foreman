/**
 * What one agent pane showed on the last settle that read it, and when that
 * screen last changed. The dispatcher keeps one per pane, so a pane whose
 * screen stops changing is found stalled whatever the harness reports about
 * its state (`docs/design/workers.md`).
 */
export interface PaneProgress {
  readonly screen: string;
  /** Epoch milliseconds of the first read that showed `screen`. */
  readonly changedAt: number;
}

/**
 * The progress of a pane after a read. An unchanged screen keeps its earlier
 * `changedAt`, so the clock runs from the first read that showed the text.
 */
export const observePane = (
  previous: PaneProgress | undefined,
  screen: string,
  now: number,
): PaneProgress =>
  previous !== undefined && previous.screen === screen ? previous : { screen, changedAt: now };

/**
 * Whether a pane's screen has been the same since at or before `cutoff`. A
 * pane with no earlier read has no history, so it is not stale: the first
 * read starts the clock.
 */
export const unchangedSince = (progress: PaneProgress | undefined, cutoff: number): boolean =>
  progress !== undefined && progress.changedAt <= cutoff;
