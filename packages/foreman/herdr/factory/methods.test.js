import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Two branches can merge cleanly while one deletes a method the other calls;
// nothing but a render reaches that call, so each mod class is checked here.
const FILES = ["main.js", "desk.js", "editor.js"];

const missingCalls = (source) => {
  const defined = new Set([
    ...[...source.matchAll(/^ {2}(?:async |get |static )?([A-Za-z_]\w*)\s*\(/gm)].map((m) => m[1]),
    ...[...source.matchAll(/this\.([A-Za-z_]\w*)\s*=/g)].map((m) => m[1]),
  ]);
  const called = new Set([...source.matchAll(/this\.([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1]));
  return [...called].filter((name) => !defined.has(name)).sort();
};

describe("mod classes", () => {
  for (const file of FILES) {
    test(`${file} calls only methods it defines`, () => {
      expect(missingCalls(readFileSync(new URL(file, import.meta.url), "utf8"))).toEqual([]);
    });
  }

  test("a call to a deleted method is found", () => {
    expect(missingCalls("class A {\n  a() {\n    this.b();\n  }\n}\n")).toEqual(["b"]);
  });
});
