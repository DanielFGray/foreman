import { describe, expect, test } from "@effect/vitest";
import { actionEntries, type Entry, LIMIT, search } from "./entries.ts";

const entry = (label: string): Entry => ({
  kind: "command",
  label,
  action: { _tag: "Run", key: label },
});

describe("palette search", () => {
  const all = [
    "open shell in alpha",
    "project alpha",
    "terminal beta (alpha) t3",
    "task ts-1 Alpha",
  ].map(entry);
  const labels = (query: string) => search(all, query).map((e) => e.label);

  test("an empty query lists the entries in order", () => {
    expect(labels("")).toEqual(all.map((e) => e.label));
  });

  test("every word must be in the label, in any case and any order", () => {
    expect(labels("ALPHA task")).toEqual(["task ts-1 Alpha"]);
    expect(labels("alpha zzz")).toEqual([]);
  });

  test("a label that starts with the first word comes first", () => {
    expect(search([...all, entry("alpha late")], "alpha")[0]?.label).toBe("alpha late");
    expect(labels("project")[0]).toBe("project alpha");
    expect(labels("task")).toEqual(["task ts-1 Alpha"]);
  });

  test("at most LIMIT rows come back", () => {
    const many = Array.from({ length: LIMIT * 2 }, (_, i) => entry(`row ${i}`));
    expect(search(many, "row")).toHaveLength(LIMIT);
  });
});

describe("palette action rows", () => {
  const rows = actionEntries([
    { name: "prefix", description: "prefix", keys: ["ctrl+a"], applies: "always", typing: true },
    {
      name: "fit",
      description: "see everything",
      keys: ["f", "home"],
      applies: "always",
      typing: false,
    },
    { name: "tidy", description: "tidy", keys: [], applies: "always", typing: false },
  ]);

  test("each action but the prefix is a row that runs it by name, labelled with its keys", () => {
    expect(rows.map((r) => r.label)).toEqual(["see everything (f / home)", "tidy"]);
    expect(rows[0]?.action).toEqual({ _tag: "Act", name: "fit" });
  });
});
