import { expect, mock, test } from "bun:test";

// Each connect hands out the next scripted socket: `read` returns its queued
// messages in order, then fails as a lost connection does.
const sockets = [];
mock.module("websocket", () => ({
  WebSocket: {
    connect: async () => {
      const script = sockets.shift();
      if (script === undefined) throw new Error("no server");
      return script;
    },
  },
}));
const { UiClient } = await import("./rpc.js");

const socket = (replies) => {
  const written = [];
  return {
    written,
    write: async (text) => written.push(JSON.parse(text)),
    read: async () => {
      await Promise.resolve();
      if (replies.length === 0) throw new Error("closed");
      return JSON.stringify(replies.shift());
    },
    close: async () => {},
  };
};

// Runs the client until `client.close()` and every scripted socket is used.
const runUntilDone = async (client) => {
  const cx = {
    sleep: async () => {
      if (sockets.length === 0) await client.close();
    },
  };
  await client.run(cx, () => {});
};

test("a stream the old server failed is asked for again on the next connection", async () => {
  const refused = { _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: [] } };
  const first = socket([refused]);
  const second = socket([]);
  sockets.push(first, second);
  const client = new UiClient("ws://test");
  const ends = [];
  client.stream("Hud", null, () => {}, (reason) => ends.push(reason));
  await runUntilDone(client);
  expect(ends).toHaveLength(1);
  expect(second.written).toContainEqual({ _tag: "Request", id: "1", tag: "Hud", payload: null, headers: [] });
});

test("a stopped stream is not asked for again", async () => {
  const first = socket([]);
  const second = socket([]);
  sockets.push(first, second);
  const client = new UiClient("ws://test");
  const id = client.stream("Hud", null, () => {}, () => {});
  client.stop(id);
  await runUntilDone(client);
  expect(second.written.filter((message) => message._tag === "Request")).toEqual([]);
});
