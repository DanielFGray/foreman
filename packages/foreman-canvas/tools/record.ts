#!/usr/bin/env bun
/**
 * Records what the canvas reads, for a replay: the UI server's Factory stream,
 * the Pipeline stream of every project the Factory names, and `hc events
 * --json`, over the same minutes. One JSON line per value, in arrival order:
 *
 *   {"at": <ms since start>, "feed": "factory", "value": <FactoryView as sent>}
 *   {"at": ..., "feed": "pipeline", "project": "<name>", "value": <ShownPipeline as sent>}
 *   {"at": ..., "feed": "hc", "line": "<one hc events line>"}
 *
 * Values are recorded as the server encoded them, so a replay feeds the
 * canvas the same JSON a live socket would.
 *
 * Usage: tools/record.ts <out.jsonl> [minutes=5] [ws://127.0.0.1:7341/rpc]
 */
import { appendFileSync, writeFileSync } from "node:fs";
const [out, minutesArg = "5", url = "ws://127.0.0.1:7341/rpc"] = process.argv.slice(2);
if (out === undefined) {
  console.error("usage: tools/record.ts <out.jsonl> [minutes] [url]");
  process.exit(2);
}
const started = Date.now();
writeFileSync(out, "");
// One synchronous append per value: a value can run to hundreds of KB, and
// the replay reads one whole JSON value per line.
const write = (entry: Record<string, unknown>) =>
  appendFileSync(out, JSON.stringify({ at: Date.now() - started, ...entry }) + "\n");

const hc = Bun.spawn(["hc", "events", "--json"], { stdout: "pipe", stderr: "inherit" });
(async () => {
  let rest = "";
  for await (const chunk of hc.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) if (line !== "") write({ feed: "hc", line });
  }
})();

const socket = new WebSocket(url);
let next = 1;
const streams = new Map<string, { feed: string; project?: string }>();
const send = (message: unknown) => socket.send(JSON.stringify(message));
const open = (tag: string, payload: unknown, feed: string, project?: string) => {
  const id = String(next++);
  streams.set(id, { feed, project });
  send({ _tag: "Request", id, tag, payload, headers: [] });
};
const pipelines = new Set<string>();
let counts = { factory: 0, pipeline: 0 };

const receive = (message: any): void => {
  if (Array.isArray(message)) return message.forEach(receive);
  if (message._tag === "Chunk") {
    const stream = streams.get(String(message.requestId));
    if (stream === undefined) return;
    for (const value of message.values) {
      write({ feed: stream.feed, ...(stream.project ? { project: stream.project } : {}), value });
      counts[stream.feed as keyof typeof counts]++;
      if (stream.feed === "factory") {
        for (const box of value.boxes) {
          if (pipelines.has(box.project)) continue;
          pipelines.add(box.project);
          open("Pipeline", { project: box.project, flow: "across" }, "pipeline", box.project);
        }
      }
    }
    send({ _tag: "Ack", requestId: message.requestId });
  } else if (message._tag === "Exit") {
    console.error(`stream ${message.requestId} ended: ${JSON.stringify(message.exit).slice(0, 300)}`);
  } else if (message._tag === "Defect") {
    console.error(`defect: ${JSON.stringify(message.defect).slice(0, 300)}`);
  }
};
socket.addEventListener("open", () => open("Factory", null, "factory"));
socket.addEventListener("message", (event) => receive(JSON.parse(String(event.data))));
socket.addEventListener("close", () => console.error("socket closed"));

setTimeout(async () => {
  socket.close();
  hc.kill();
  console.error(`recorded ${counts.factory} factory and ${counts.pipeline} pipeline values to ${out}`);
  process.exit(0);
}, Number(minutesArg) * 60_000);
