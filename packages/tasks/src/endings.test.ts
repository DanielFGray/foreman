import { describe, expect, it } from "vitest";
import { blockedReasonOf, isExit, isNamed } from "./endings.ts";

describe("endings", () => {
  it("tells a drawn exit, a blocked ending and a process ending apart", () => {
    const read = (ending: string) => [isNamed(ending), isExit(ending), blockedReasonOf(ending)];
    expect(read("done")).toEqual([true, true, undefined]);
    expect(read("blocked-stale-brief")).toEqual([true, false, "stale-brief"]);
    expect(read("stopped")).toEqual([false, false, undefined]);
    // Only the four reasons are blocked endings; another `blocked-` name is a drawn exit.
    expect(read("blocked-forever")).toEqual([true, true, undefined]);
  });
});
