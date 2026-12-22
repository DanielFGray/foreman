// Why each stage and each fleet slot stands still, in words. Foreman computes
// the stalls (`packages/foreman/src/stalls.ts`); this module only says them,
// in the words of `stallText` in `packages/foreman/src/floor-view.ts`, which
// the web floor draws, so `bun test` runs it.

// Each stage's stall (`stageStalls` in foreman's `src/stalls.ts`), in stage
// order, as `{ stage, text, stopped }`: `stopped` when the stage holds work
// back (no power, or its output full). A stage with no work and nothing held
// gets no line: a card says only what is moving or why it is not.
export const stallLines = (stalls) =>
  Object.entries(stalls)
    .filter(([, stall]) => !isIdle(stall))
    .map(([stage, stall]) => ({
      stage,
      text: `${stage}: ${stallText(stall)}`,
      stopped: stall._tag === "no-power" || stall._tag === "output-full",
    }));

const isIdle = (stall) => stall._tag === "no-input" && stall.why === null;

// A stall in one line.
export const stallText = (stall) => {
  switch (stall._tag) {
    case "working":
      return "working";
    case "no-input":
      return stall.why === null ? "no input" : `no input: ${stall.waiting} held, ${stall.why}`;
    case "output-full":
      return `output full: waits on ${stall.waitsOn}`;
    case "no-power":
      return `no power: ${stall.accounts.join(", ")}, ${
        stall.freeAt === null ? "return unknown" : `back ${clockOf(stall.freeAt)}`
      }`;
  }
};

const clockOf = (iso) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// The floor's slots in one line, `{ text, tip, stopped }`: how many slots are
// free and the one reason they share (`slotStalls` gives every free slot the
// same stall), or that all of them work. The tip says each slot's task or
// reason, as the web floor's slot strip does.
export const slotsLine = (slots) => {
  const free = slots.filter((slot) => slot.task === null);
  const stall = free[0]?.stall;
  return {
    text: stall === undefined ? "all working" : `${free.length} free: ${stallText(stall)}`,
    tip: slots
      .map((slot, index) => `slot ${index + 1}: ${slot.task ?? stallText(slot.stall)}`)
      .join("\n"),
    stopped: stall?._tag === "no-power",
  };
};
