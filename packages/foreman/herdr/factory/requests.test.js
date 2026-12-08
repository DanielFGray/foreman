import { describe, expect, test } from "bun:test";
import { sleep } from "bun";
import { Requests } from "./requests.js";

// A server whose answers the test releases one at a time, in order.
const heldServer = () => {
  const sent = [];
  const held = [];
  let refreshes = 0;
  const requests = new Requests({
    send: (request) => {
      sent.push(request);
      return new Promise((resolve) => held.push(resolve));
    },
    refresh: () => {
      refreshes += 1;
      return Promise.resolve({ ok: true, value: { reading: `fresh ${refreshes}` } });
    },
    changed: () => {},
  });
  const answer = async (outcome) => {
    held.shift()(outcome);
    await sleep(0);
  };
  return { requests, sent, answer, refreshes: () => refreshes };
};

const edit = (name) => ({ _tag: "Edit", change: { name } });

describe("Requests", () => {
  test("sends one request at a time, in order, and each edit's answer becomes the reading", async () => {
    const { requests, sent, answer } = heldServer();
    requests.enqueue(edit("a"));
    requests.enqueue(edit("b"));
    expect(sent).toEqual([edit("a")]);
    await answer({ ok: true, value: { reading: "after a" } });
    expect(requests.base).toEqual({ reading: "after a" });
    expect(sent).toEqual([edit("a"), edit("b")]);
    await answer({ ok: true, value: { reading: "after b" } });
    expect(requests.base).toEqual({ reading: "after b" });
    expect(requests.pending).toEqual([]);
  });

  test("a stream frame moves the reading only while nothing waits", async () => {
    const { requests, answer } = heldServer();
    requests.observe({ reading: "frame 1" });
    requests.enqueue(edit("a"));
    requests.observe({ reading: "frame 2" });
    expect(requests.base).toEqual({ reading: "frame 1" });
    await answer({ ok: true, value: { reading: "after a" } });
    requests.observe({ reading: "frame 3" });
    expect(requests.base).toEqual({ reading: "frame 3" });
  });

  test("two edits then a discard send both edits before the discard, then read the draft again", async () => {
    const { requests, sent, answer, refreshes } = heldServer();
    requests.enqueue(edit("a"));
    requests.enqueue(edit("b"));
    requests.enqueue({ _tag: "Discard" });
    await answer({ ok: true, value: {} });
    await answer({ ok: true, value: {} });
    expect(sent.map((one) => one._tag)).toEqual(["Edit", "Edit", "Discard"]);
    await answer({ ok: true, value: "discarded" });
    expect(refreshes()).toBe(1);
    expect(requests.base).toEqual({ reading: "fresh 1" });
  });

  test("a refused edit drops the edits and saves after it, and a discard behind it still runs", async () => {
    const { requests, sent, answer } = heldServer();
    requests.enqueue(edit("a"));
    requests.enqueue(edit("b"));
    requests.enqueue({ _tag: "Save" });
    requests.enqueue({ _tag: "Discard" });
    await answer({ ok: false, reason: "no such wire" });
    expect(requests.message).toBe("no such wire");
    expect(sent.map((one) => one._tag)).toEqual(["Edit", "Discard"]);
  });

  test("a waiting discard refuses a new edit", () => {
    const { requests, sent } = heldServer();
    requests.enqueue({ _tag: "Discard" });
    requests.enqueue(edit("late"));
    expect(sent).toEqual([{ _tag: "Discard" }]);
    expect(requests.pending).toEqual([{ _tag: "Discard" }]);
    expect(requests.message).toContain("discard is waiting");
  });

  test("tells its listener which block an edit added", async () => {
    const added = [];
    let release;
    const requests = new Requests({
      send: () => new Promise((resolve) => (release = resolve)),
      refresh: () => Promise.resolve({ ok: true, value: {} }),
      changed: (block) => added.push(block),
    });
    requests.enqueue(edit("a"));
    release({ ok: true, value: { added: "agent-2" } });
    await sleep(0);
    expect(added.at(-1)).toBe("agent-2");
  });
});
