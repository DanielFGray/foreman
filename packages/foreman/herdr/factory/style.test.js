import { describe, expect, test } from "bun:test";
import { buttonFill, buttonHover, fade } from "./style.js";

describe("buttonFill", () => {
  test("picks input when raised would vanish into a card's border", () => {
    expect(buttonFill({ raised: "#313244", border: "#313244", input: "#45475a" })).toBe("#45475a");
  });
  test("picks raised when it differs from the border", () => {
    expect(buttonFill({ raised: "#2a2a2a", border: "#444444", input: "#555555" })).toBe("#2a2a2a");
  });
});

describe("buttonHover", () => {
  test("is selected when that differs from the fill", () => {
    const t = {
      raised: "#222222",
      border: "#444444",
      input: "#555555",
      selected: "#666666",
      accent: "#89b4fa",
    };
    expect(buttonHover(t)).toBe("#666666");
  });
  test("tints with the accent when selected equals the fill", () => {
    const t = {
      raised: "#313244",
      border: "#313244",
      input: "#45475a",
      selected: "#45475a",
      accent: "#89b4fa",
    };
    expect(buttonHover(t)).toBe("#89b4fa59");
  });
});

describe("fade", () => {
  test("appends an alpha byte to a 6-digit hex colour", () => {
    expect(fade("#89b4fa", 0.5)).toBe("#89b4fa80");
    expect(fade("#89b4fa", 1)).toBe("#89b4faff");
  });
  test("leaves a colour it cannot parse unchanged", () => {
    expect(fade("rgb(1,2,3)", 0.5)).toBe("rgb(1,2,3)");
  });
});
