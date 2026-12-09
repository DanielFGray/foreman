import { describe, expect, test } from "bun:test";
import { addressOf, sayArgs, sayChoices, sayProps } from "./say.js";

const boxes = [
  { project: "api", directory: "/build/api" },
  { project: "away", directory: null },
  { project: "web", directory: "/build/web" },
];

describe("sayChoices", () => {
  test("offers the projects that have a checkout", () => {
    expect(sayChoices(boxes, null, null).projects).toEqual(["api", "web"]);
  });
  test("starts on the selected token's project, then the focus, then the first", () => {
    expect(sayChoices(boxes, "web", "api").selected).toBe("web");
    expect(sayChoices(boxes, null, "web").selected).toBe("web");
    expect(sayChoices(boxes, null, null).selected).toBe("api");
  });
  test("skips a selection that cannot take words", () => {
    expect(sayChoices(boxes, "away", null).selected).toBe("api");
  });
  test("has no selection on an empty floor", () => {
    expect(sayChoices([], null, null)).toEqual({ projects: [], selected: null });
  });
});

describe("sayProps", () => {
  const published = { projects: ["api", "web"], selected: "web" };
  test("a card's project wins over the published selection", () => {
    expect(sayProps("api", published)).toEqual({ projects: ["api", "web"], project: "api" });
  });
  test("the bar's button starts on the selection", () => {
    expect(sayProps(null, published)).toEqual({ projects: ["api", "web"], project: "web" });
  });
  test("a card's project the list lacks is still offered", () => {
    expect(sayProps("new", published).projects).toEqual(["new", "api", "web"]);
  });
  test("no choices and no project leaves nothing to say to", () => {
    expect(sayProps(null, { projects: [], selected: null })).toEqual({ projects: [], project: null });
  });
});

describe("sayArgs", () => {
  test("names the project, then the trimmed words as one argument", () => {
    expect(sayArgs("api", "  add a health check  ")).toEqual(["intake", "api", "add a health check"]);
  });
});

describe("addressOf", () => {
  test("reads the terminal of a started agent", () => {
    expect(addressOf("intake api: started in hc terminal t7\n")).toBe("t7");
  });
  test("reads the terminal of a live agent that was sent the words", () => {
    expect(addressOf("intake api: sent to the live agent in hc terminal machine/t9\n")).toBe(
      "machine/t9",
    );
  });
  test("is null when the output names no terminal", () => {
    expect(addressOf("")).toBeNull();
  });
});
