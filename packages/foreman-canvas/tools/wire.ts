#!/usr/bin/env bun
/**
 * Check: the canvas sends the same request JSON as the herdr floor's
 * `herdr/factory/rpc.js` for each action, against one fake UI server.
 *
 * The server plays the same scenario to each client and logs every frame the
 * client sends:
 *   1. on the Factory request, a Factory value where p1 is busiest;
 *   2. on the Pipeline request for p1, a Pipeline value;
 *   3. a Factory value where p2 is busiest;
 *   4. after the Interrupt and the Pipeline request for p2, it drops the socket;
 *   5. it takes the reconnect's requests, waits QUIET ms for stray frames, ends.
 *
 * The rpc.js client runs in this process with herdr-app's `websocket` module
 * shimmed over Bun's WebSocket, driven by rpc.js's own `stream` and `stop`
 * with the canvas's rule (the busiest box). The canvas runs headless in Godot
 * (`tests/wire.gd`). The two logs must be deep-equal, frame by frame.
 *
 * Usage: bun tools/wire.ts  (exits 1 on any difference)
 */
import { Arbitrary, Effect, Schema as S } from "effect";
import { STREAMS, wireSchema } from "./contract.ts";

const TIMEOUT = 20_000;
const QUIET = 800;
const here = new URL("..", import.meta.url).pathname;
const rpcJs = new URL("../../foreman/herdr/factory/rpc.js", import.meta.url).pathname;

type Frame = { conn: number; message: any };

// --- the values the server sends -------------------------------------------

const token = (key: string, project: string) => ({
  key,
  label: `task ${key}`,
  project,
  parent: null,
  lane: "queue",
  state: "waiting",
  node: "queue",
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: null,
  startedAt: null,
});

const box = (project: string, row: number, tokens: number) => ({
  project,
  column: 0,
  row,
  directory: `/work/${project}`,
  stopped: [],
  unreachable: null,
  tokens: Array.from({ length: tokens }, (_, i) => token(`${project}-${i}`, project)),
  starved: [],
});

const factory = (p1: number, p2: number) => ({
  observedAt: null,
  dispatcher: null,
  paused: false,
  slots: 2,
  running: 0,
  availableMemory: null,
  power: null,
  lanes: ["blocked"],
  boxes: [box("p1", 0, p1), box("p2", 1, p2)],
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

// A Pipeline value from the contract's own Arbitrary, small, with a drawing
// of one block, so the canvas has something it can lay out. The first sample
// whose JSON holds no lone UTF-16 surrogate: Godot's JSON parser refuses one
// (a decoding finding, outside what this check compares), and the canvas then
// drops the whole message.
const encodePipeline = S.encodeSync(wireSchema(STREAMS.Pipeline));
const LONE_SURROGATE = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;
const sample = Effect.runSync(
  Arbitrary.sampleEffect(Arbitrary.schema(wireSchema(STREAMS.Pipeline)), { count: 50, size: 2, seed: 7 }),
).find((value) => !LONE_SURROGATE.test(JSON.stringify(encodePipeline(value))));
if (sample === undefined) throw new Error("no Pipeline sample without a lone surrogate");
const drawing = {
  flow: "across",
  width: 124,
  height: 68,
  blocks: [{ id: "queue", kind: "source", icon: "", summary: "", x: 12, y: 12, w: 100, h: 44 }],
  wires: [],
};
const pipeline = (project: string) => {
  const value = { ...(encodePipeline(sample) as any), project, drawing, draft: null };
  S.decodeUnknownSync(wireSchema(STREAMS.Pipeline))(value);
  return value;
};

const A = factory(2, 1);
const B = factory(1, 3);
for (const value of [A, B]) S.decodeUnknownSync(wireSchema(STREAMS.Factory))(value);

// --- the fake server ---------------------------------------------------------

class Session {
  frames: Array<Frame> = [];
  taken = new Set<number>();
  conn = 0;
  socket: any = null;
  wake: () => void = () => {};

  open(ws: any) {
    this.conn++;
    this.socket = ws;
    this.wake();
  }
  frame(ws: any, text: string) {
    if (ws !== this.socket) return;
    this.frames.push({ conn: this.conn, message: JSON.parse(text) });
    this.wake();
  }
  send(message: unknown) {
    this.socket.send(JSON.stringify(message));
  }
  drop() {
    this.socket.close();
    this.socket = null;
  }

  /** The first frame not yet taken that `match` accepts, waiting for one. */
  async expect(what: string, match: (f: Frame) => boolean): Promise<any> {
    const deadline = Date.now() + TIMEOUT;
    for (;;) {
      const at = this.frames.findIndex((f, i) => !this.taken.has(i) && match(f));
      if (at >= 0) {
        this.taken.add(at);
        return this.frames[at]!.message;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, 100);
      });
    }
  }

  async connected(n: number) {
    const deadline = Date.now() + TIMEOUT;
    while (this.conn < n) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for connection ${n}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

let session = new Session();

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, srv) {
    return srv.upgrade(req) ? undefined : new Response("websocket only", { status: 400 });
  },
  websocket: {
    open: (ws) => session.open(ws),
    message: (ws, text) => session.frame(ws, String(text)),
  },
});
const url = `ws://127.0.0.1:${server.port}/rpc`;

const request = (tag: string, conn: number, project?: string) => (f: Frame) =>
  f.conn === conn &&
  f.message._tag === "Request" &&
  f.message.tag === tag &&
  (project === undefined || f.message.payload?.project === project);
const ack = (id: string, conn = 1) => (f: Frame) =>
  f.conn === conn && f.message._tag === "Ack" && f.message.requestId === id;

async function scenario(s: Session) {
  await s.connected(1);
  const f = await s.expect("Factory request", request("Factory", 1));
  s.send({ _tag: "Chunk", requestId: f.id, values: [A] });
  await s.expect("Ack of Factory A", ack(f.id));
  const p1 = await s.expect("Pipeline request for p1", request("Pipeline", 1, "p1"));
  s.send({ _tag: "Chunk", requestId: p1.id, values: [pipeline("p1")] });
  await s.expect("Ack of Pipeline p1", ack(p1.id));
  s.send({ _tag: "Chunk", requestId: f.id, values: [B] });
  await s.expect("Interrupt of p1", (fr) => fr.conn === 1 && fr.message._tag === "Interrupt");
  await s.expect("Pipeline request for p2", request("Pipeline", 1, "p2"));
  await s.expect("Ack of Factory B", ack(f.id));
  s.drop();
  await s.connected(2);
  await s.expect("Factory request again", request("Factory", 2));
  await s.expect("Pipeline request again", request("Pipeline", 2, "p2"));
  await new Promise((resolve) => setTimeout(resolve, QUIET));
  return s.frames;
}

// --- the rpc.js client -------------------------------------------------------

/** herdr-app's `websocket` module, over Bun's WebSocket. */
class ShimSocket {
  queue: Array<string> = [];
  waiting: Array<{ resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  closed: Error | null = null;
  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const w = this.waiting.shift();
      if (w) w.resolve(String(e.data));
      else this.queue.push(String(e.data));
    });
    ws.addEventListener("close", () => {
      this.closed = new Error("closed");
      for (const w of this.waiting.splice(0)) w.reject(this.closed);
    });
  }
  static connect(target: string): Promise<ShimSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(target);
      ws.addEventListener("open", () => resolve(new ShimSocket(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error("connect failed")), { once: true });
    });
  }
  read(): Promise<string> {
    const next = this.queue.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }
  async write(text: string) {
    this.ws.send(text);
  }
  async close() {
    this.ws.close();
  }
}

Bun.plugin({
  name: "herdr-websocket",
  setup(build) {
    build.module("websocket", () => ({ exports: { WebSocket: ShimSocket }, loader: "object" }));
  },
});

/** The canvas's rule: the box with the most tokens, the first on a tie. */
const busiest = (value: any): string => {
  let best = "";
  let most = -1;
  for (const b of value.boxes) {
    if (b.tokens.length > most) {
      best = b.project;
      most = b.tokens.length;
    }
  }
  return best;
};

async function runRpcJs(): Promise<Array<Frame>> {
  const { UiClient } = await import(rpcJs);
  const client = new UiClient(url);
  let project = "";
  let pipelineId: string | null = null;
  client.stream(
    "Factory",
    null,
    (value: any) => {
      const next = busiest(value);
      if (next === project) return;
      if (pipelineId !== null) client.stop(pipelineId);
      project = next;
      pipelineId = client.stream("Pipeline", { project, flow: "across" }, () => {}, () => {});
    },
    () => {},
  );
  const cx = { sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) };
  const running = client.run(cx, () => {});
  try {
    return await scenario(session);
  } finally {
    await client.close();
    await running;
  }
}

async function runCanvas(): Promise<{ frames: Array<Frame>; log: string }> {
  const godot = Bun.spawn(
    ["godot", "--headless", "--path", here, "--script", "res://tests/wire.gd", "--", `--url=${url}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    return { frames: await scenario(session), log: "" };
  } catch (error) {
    godot.kill();
    const log = (await new Response(godot.stdout).text()) + (await new Response(godot.stderr).text());
    throw new Error(`${(error as Error).message}\n--- godot output ---\n${log}`);
  } finally {
    godot.kill();
  }
}

// --- the comparison ----------------------------------------------------------

const ACTIONS: Array<[string, (f: Frame, frames: Array<Frame>) => boolean]> = [
  ["(a) open Factory, payload null", (f) => f.conn === 1 && f.message.tag === "Factory"],
  ["(b) Ack every Chunk", (f) => f.message._tag === "Ack"],
  ["(c) open Pipeline for the busiest", (f) => f.conn === 1 && f.message.tag === "Pipeline" && f.message.payload?.project === "p1"],
  [
    "(d) Interrupt the old, open the new",
    (f) => f.conn === 1 && (f.message._tag === "Interrupt" || (f.message.tag === "Pipeline" && f.message.payload?.project === "p2")),
  ],
  ["(e) reconnect asks again", (f) => f.conn === 2],
];

const show = (frames: Array<Frame>) => frames.map((f) => `${f.conn} ${JSON.stringify(f.message)}`);

let failed = false;
try {
  const herdr = await runRpcJs();
  session = new Session();
  const { frames: canvas } = await runCanvas();

  const left = show(herdr);
  const right = show(canvas);
  const width = Math.max(...left.map((l) => l.length), 10);
  console.log(`${"rpc.js".padEnd(width)}  │ canvas`);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const mark = Bun.deepEquals(herdr[i], canvas[i]) ? " " : "≠";
    console.log(`${(left[i] ?? "").padEnd(width)} ${mark}│ ${right[i] ?? ""}`);
  }
  console.log();
  for (const [name, pick] of ACTIONS) {
    const a = herdr.filter((f) => pick(f, herdr));
    const b = canvas.filter((f) => pick(f, canvas));
    const same = a.length > 0 && Bun.deepEquals(a, b);
    if (!same) failed = true;
    console.log(`${same ? "same" : "DIFFERENT"}  ${name}  (${a.length} frames from rpc.js, ${b.length} from the canvas)`);
  }
  const whole = Bun.deepEquals(herdr, canvas);
  if (!whole) failed = true;
  console.log(`${whole ? "same" : "DIFFERENT"}  every frame, in order  (${herdr.length} vs ${canvas.length})`);
} catch (error) {
  failed = true;
  console.error(`wire check failed: ${(error as Error).message}`);
} finally {
  server.stop(true);
}
process.exit(failed ? 1 : 0);
