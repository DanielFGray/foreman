import { describe, expect, test } from "@effect/vitest";
import { burstWait, gapWait, MAX_BURST_MILLIS } from "./pacing.ts";

describe("burstWait", () => {
  test("waits the debounce after a lone signal", () => {
    expect(burstWait({ first: 1000, last: 1000 }, 1000, 200)).toBe(200);
    expect(burstWait({ first: 1000, last: 1000 }, 1150, 200)).toBe(50);
    expect(burstWait({ first: 1000, last: 1000 }, 1200, 200)).toBe(0);
  });

  test("restarts the debounce at each new signal", () => {
    expect(burstWait({ first: 1000, last: 1150 }, 1150, 200)).toBe(200);
  });

  test("stops waiting at the cap while signals keep coming", () => {
    const burst = { first: 1000, last: 1000 + MAX_BURST_MILLIS - 50 };
    expect(burstWait(burst, burst.last, 200)).toBe(50);
    expect(burstWait(burst, 1000 + MAX_BURST_MILLIS, 200)).toBe(0);
  });

  test("a zero debounce goes at once", () => {
    expect(burstWait({ first: 5, last: 5 }, 5, 0)).toBe(0);
  });
});

describe("gapWait", () => {
  test("waits out what is left of the gap", () => {
    expect(gapWait(1000, 1300, 1000)).toBe(700);
    expect(gapWait(1000, 2000, 1000)).toBe(0);
    expect(gapWait(1000, 5000, 1000)).toBe(0);
  });
});
