import { describe, expect, test } from "bun:test";
import { causeError } from "./reason.js";

describe("causeError", () => {
  test("carries the failing error's tag and its text", () => {
    const error = causeError([{ _tag: "Fail", error: { _tag: "WorkUnderWay", detail: "busy" } }]);
    expect(error.message).toBe("busy");
    expect(error.tag).toBe("WorkUnderWay");
  });
  test("a defect has no tag", () => {
    const error = causeError([{ _tag: "Die", defect: "boom" }]);
    expect(error.message).toBe("boom");
    expect(error.tag).toBeUndefined();
  });
});
