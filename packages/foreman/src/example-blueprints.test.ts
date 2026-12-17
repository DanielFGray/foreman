import { describe, expect, test } from "@effect/vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema as S } from "effect";
import { expand } from "./composite.ts";
import { Drawing, problemsOf, type SeatOffers } from "./pipeline.ts";
import { COMMAND_KINDS } from "./pipeline-fixture.ts";

const DIRECTORY = join(import.meta.dirname, "..", "examples", "blueprints");
const OFFERS: SeatOffers = {
  rungs: [{ name: "cheap", author: true }],
  reviewers: ["sharp"],
};

const examples = readdirSync(DIRECTORY).filter((name) => name.endsWith(".json"));

describe("the example blueprints", () => {
  test("there are examples to copy", () => {
    expect(examples.toSorted()).toEqual(["checkout.json", "direct.json", "worktree.json"]);
  });

  test.each(examples)("%s decodes as a drawing and runs with no problems", (name) => {
    const text = readFileSync(join(DIRECTORY, name), "utf8");
    const drawing = S.decodeUnknownSync(Drawing)(JSON.parse(text));
    const expanded = expand(drawing, {});
    if (expanded._tag !== "Expanded") throw new Error(`${name}: ${expanded.problems.join("; ")}`);
    expect(problemsOf(expanded.pipeline, OFFERS, COMMAND_KINDS)).toEqual([]);
  });
});
