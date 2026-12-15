/**
 * The web renderer against the vocabulary: every tag has a painter, each tag
 * draws into the DOM, and an event reaches the plugin host with its node id.
 * Runs in Chromium because the renderer is DOM code.
 */
import { describe, expect, it } from "vitest";
import type { Op } from "foreman-plugins/contract";
import { layoutTags, leafTags, textParents, type TagName } from "foreman-plugins/vocabulary";
import {
  chordOf,
  makeWebRenderer,
  paintedTags,
  painters,
  type Emit,
} from "../../src/plugin/web-renderer.ts";

const vocabulary = [...layoutTags, ...textParents, ...leafTags].sort();

const noCard = () => ({ element: document.createElement("div"), dispose: () => {} });

/** A root in the document and a renderer for it, with the events it reports. */
const mount = () => {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const events: Array<{ node: number; event: string; payload: Record<string, unknown> }> = [];
  const emit: Emit = (node, event, payload) => events.push({ node, event, payload });
  const renderer = makeWebRenderer(root, { emit, card: noCard });
  return { root, events, renderer };
};

describe("the web renderer's tags", () => {
  it("paints exactly the vocabulary's tags", () => {
    expect(Object.keys(painters).sort()).toEqual(vocabulary);
    expect([...paintedTags].sort()).toEqual(vocabulary);
  });

  it("creates every tag under the root, one element each", () => {
    const { root, renderer } = mount();
    const ops: Array<Op> = paintedTags.map((tag: TagName, index) => ({
      _tag: "Create",
      id: index + 1,
      tag,
    }));
    renderer.apply(ops);
    const inserts: Array<Op> = paintedTags.map((_, index) => ({
      _tag: "Insert",
      parent: 0,
      id: index + 1,
      before: null,
    }));
    renderer.apply(inserts);
    expect(root.children.length).toBe(paintedTags.length);
    renderer.dispose();
  });
});

describe("the web renderer's events", () => {
  it("reports a button's click with its node id", () => {
    const { root, events, renderer } = mount();
    renderer.apply([
      { _tag: "Create", id: 1, tag: "button" },
      { _tag: "Text", id: 2, text: "pan" },
      { _tag: "Insert", parent: 0, id: 1, before: null },
      { _tag: "Insert", parent: 1, id: 2, before: null },
      { _tag: "Listen", id: 1, events: ["click"] },
    ]);
    expect(root.querySelector("button")?.textContent).toBe("pan");
    root.querySelector("button")?.click();
    expect(events).toEqual([{ node: 1, event: "click", payload: {} }]);
    renderer.dispose();
  });

  it("reports a list row's index as select", () => {
    const { root, events, renderer } = mount();
    renderer.apply([
      { _tag: "Create", id: 1, tag: "list" },
      { _tag: "Prop", id: 1, name: "items", value: ["a", "b"] },
      { _tag: "Insert", parent: 0, id: 1, before: null },
      { _tag: "Listen", id: 1, events: ["select"] },
    ]);
    root.querySelectorAll("li")[1]?.click();
    expect(events).toEqual([{ node: 1, event: "select", payload: { index: 1 } }]);
    renderer.dispose();
  });

  it("reports an input's text as change, and a re-sent Listen does not double it", () => {
    const { root, events, renderer } = mount();
    renderer.apply([
      { _tag: "Create", id: 1, tag: "input" },
      { _tag: "Insert", parent: 0, id: 1, before: null },
      { _tag: "Listen", id: 1, events: ["change"] },
      { _tag: "Listen", id: 1, events: ["change"] },
    ]);
    const input = root.querySelector("input");
    if (input === null) throw new Error("no input drawn");
    input.value = "term-2";
    input.dispatchEvent(new Event("input"));
    expect(events).toEqual([{ node: 1, event: "change", payload: { value: "term-2" } }]);
    renderer.dispose();
  });

  it("names a chord the way the vocabulary writes it", () => {
    const keyboard = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
    expect(chordOf(keyboard({ key: "k", ctrlKey: true }))).toBe("ctrl+k");
    expect(chordOf(keyboard({ key: "P", ctrlKey: true, shiftKey: true }))).toBe("ctrl+shift+p");
    expect(chordOf(keyboard({ key: " " }))).toBe("space");
    expect(chordOf(keyboard({ key: "/", metaKey: true }))).toBe("meta+slash");
  });
});

describe("the web renderer's removal and re-listen", () => {
  it("removing a node releases its descendants: a card is disposed and a key stops listening", () => {
    const root = document.createElement("div");
    document.body.replaceChildren(root);
    const events: Array<{ node: number; event: string }> = [];
    let disposed = 0;
    const renderer = makeWebRenderer(root, {
      emit: (node, event) => events.push({ node, event }),
      card: () => ({
        element: document.createElement("div"),
        dispose: () => {
          disposed += 1;
        },
      }),
    });
    renderer.apply([
      { _tag: "Create", id: 1, tag: "stack" },
      { _tag: "Create", id: 2, tag: "terminal" },
      { _tag: "Create", id: 3, tag: "key" },
      { _tag: "Insert", parent: 0, id: 1, before: null },
      { _tag: "Insert", parent: 1, id: 2, before: null },
      { _tag: "Insert", parent: 1, id: 3, before: null },
      { _tag: "Prop", id: 2, name: "address", value: "t1" },
      { _tag: "Prop", id: 3, name: "chord", value: "ctrl+k" },
      { _tag: "Listen", id: 3, events: ["press"] },
      { _tag: "Remove", id: 1 },
    ]);
    expect(disposed).toBe(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    expect(events).toEqual([]);
    renderer.dispose();
  });

  it("a re-sent Listen does not stack a button's click", () => {
    const { root, events, renderer } = mount();
    renderer.apply([
      { _tag: "Create", id: 1, tag: "button" },
      { _tag: "Insert", parent: 0, id: 1, before: null },
      { _tag: "Listen", id: 1, events: ["click"] },
      { _tag: "Listen", id: 1, events: ["click"] },
    ]);
    root.querySelector("button")?.click();
    expect(events.map((event) => event.event)).toEqual(["click"]);
    renderer.apply([{ _tag: "Listen", id: 1, events: [] }]);
    root.querySelector("button")?.click();
    expect(events.length).toBe(1);
    renderer.dispose();
  });

  it("a re-sent Listen does not stack a line's click", () => {
    const { root, events, renderer } = mount();
    renderer.apply([
      { _tag: "Create", id: 1, tag: "line" },
      { _tag: "Insert", parent: 0, id: 1, before: null },
      { _tag: "Listen", id: 1, events: ["click"] },
      { _tag: "Listen", id: 1, events: ["click"] },
    ]);
    root.querySelector<HTMLElement>(".plugin-line")?.click();
    expect(events.map((event) => event.event)).toEqual(["click"]);
    renderer.dispose();
  });
});
