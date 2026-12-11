import { describe, expect, test } from "bun:test";
import { lastLines } from "./screen.js";

describe("lastLines", () => {
  test("keeps the last n lines and drops trailing blank ones", () => {
    expect(lastLines("a\nb\nc\nd\n\n   \n\n", 2)).toBe("c\nd");
  });

  test("keeps blank lines between text", () => {
    expect(lastLines("a\n\nb\n\n", 3)).toBe("a\n\nb");
  });

  test("strips ANSI colour and cursor escapes", () => {
    expect(lastLines("\x1b[31mred\x1b[0m ok\n\x1b[2K\x1b]0;title\x07done", 5)).toBe("red ok\ndone");
  });

  test("cuts a long line to the width with an ellipsis", () => {
    expect(lastLines("abcdefghij", 3, 6)).toBe("abcde…");
  });

  test("handles CRLF and an empty screen", () => {
    expect(lastLines("a\r\nb\r\n", 5)).toBe("a\nb");
    expect(lastLines("\n \n", 5)).toBe("");
  });
});
