import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The versioned layout places the pane header, so a stock header left behind
// would show again after an install.
const layout = JSON.parse(readFileSync(`${import.meta.dir}/../layouts/foreman-left.json`, "utf8"));

const headers = (node, found = []) => {
  if (Array.isArray(node)) node.forEach((child) => headers(child, found));
  else if (node && typeof node === "object") {
    if (node.header) found.push(node.header.content);
    Object.values(node).forEach((child) => headers(child, found));
  }
  return found;
};

describe("foreman-left layout", () => {
  test("every pane header is the factory's pane part", () => {
    expect(headers(layout)).toEqual([{ mod: "factory", props: { part: "pane" } }]);
  });
});

test("the shipped layout mounts the agent rail beside the floor", () => {
  const find = (node) => node.id === "agent-rail" ? node :
    (node.children ?? []).map(find).find(Boolean);
  expect(find(layout)?.content).toEqual({ mod: "factory", props: { part: "rail" } });
});
