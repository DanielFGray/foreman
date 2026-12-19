#!/usr/bin/env bun
/**
 * Check: the canvas sends the same request JSON as the herdr floor's
 * `packages/foreman-herdr/factory/rpc.js` for each action, against one fake UI server.
 *
 * The server plays the same scenario to each client and logs every frame the
 * client sends:
 *   1. on the Factory request, a Factory value with boxes p1 and p2; the
 *      FloorLayout request is taken;
 *   2. on the Pipeline requests for p1 and p2, a Pipeline value for p1;
 *   3. a Factory value with boxes p2 and p3: p1 has left;
 *   4. after the Interrupt of p1 and the Pipeline request for p3, it drops
 *      the socket;
 *   5. it takes the reconnect's requests, waits QUIET ms for stray frames, ends.
 *
 * The rpc.js client runs in this process with herdr-app's `websocket` module
 * shimmed over Bun's WebSocket, driven by rpc.js's own `stream` and `stop`
 * with the canvas's rule (one Pipeline stream per Factory box). The canvas runs headless in Godot
 * (`tests/wire.gd`). The two logs must be deep-equal, frame by frame.
 *
 * Usage: bun tools/wire.ts  (exits 1 on any difference)
 */
import { Arbitrary, Effect, Schema as S } from "effect";
import { STREAMS, wireSchema } from "./contract.ts";
import { fake, QUIET, url, server, type Frame, type Session } from "./wire-kit.ts";

const here = new URL("..", import.meta.url).pathname;
const rpcJs = new URL("../../foreman-herdr/factory/rpc.js", import.meta.url).pathname;

// --- the values the server sends -------------------------------------------

/** A stage with nothing to take, as a quiet floor shows every stage. */
const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;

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
  changes: { files: 2, added: 5, removed: 1, uncommitted: 1 },
});

const box = (project: string, row: number, tokens: number) => ({
  project,
  column: 0,
  row,
  directory: `/work/${project}`,
  stopped: [],
  unreachable: null,
  tokens: Array.from({ length: tokens }, (_, i) => token(`${project}-${i}`, project)),
  stalls: {
    queue: IDLE_STALL,
    author: IDLE_STALL,
    review: IDLE_STALL,
    proof: IDLE_STALL,
    landing: IDLE_STALL,
  },
});

const factory = (projects: Array<string>) => ({
  observedAt: null,
  dispatcher: null,
  paused: false,
  slots: 2,
  slotStalls: [],
  running: 0,
  availableMemory: null,
  power: null,
  lanes: ["blocked"],
  boxes: projects.map((project, row) => box(project, row, row + 1)),
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

// A Pipeline value from the contract's own Arbitrary, small, with a drawing
// of one block, so the canvas has something it can lay out.
const encodePipeline = S.encodeSync(wireSchema(STREAMS.Pipeline));
const [sample] = Effect.runSync(
  Arbitrary.sampleEffect(Arbitrary.schema(wireSchema(STREAMS.Pipeline)), { count: 1, size: 2, seed: 7 }),
);
const drawing = {
  flow: "across",
  width: 124,
  height: 68,
  blocks: [{ id: "queue", kind: "source", icon: "", summary: "", facing: "right", x: 12, y: 12, w: 100, h: 44 }],
  wires: [],
};
const pipeline = (project: string) => {
  const value = { ...(encodePipeline(sample) as any), project, drawing, draft: null };
  S.decodeUnknownSync(wireSchema(STREAMS.Pipeline))(value);
  return value;
};

const A = factory(["p1", "p2"]);
const B = factory(["p2", "p3"]);
for (const value of [A, B]) S.decodeUnknownSync(wireSchema(STREAMS.Factory))(value);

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
  await s.expect("FloorLayout request", request("FloorLayout", 1));
  await s.expect("Ack of Factory A", ack(f.id));
  const p1 = await s.expect("Pipeline request for p1", request("Pipeline", 1, "p1"));
  await s.expect("Pipeline request for p2", request("Pipeline", 1, "p2"));
  s.send({ _tag: "Chunk", requestId: p1.id, values: [pipeline("p1")] });
  await s.expect("Ack of Pipeline p1", ack(p1.id));
  s.send({ _tag: "Chunk", requestId: f.id, values: [B] });
  await s.expect("Interrupt of p1", (fr) => fr.conn === 1 && fr.message._tag === "Interrupt" && fr.message.requestId === p1.id);
  await s.expect("Pipeline request for p3", request("Pipeline", 1, "p3"));
  await s.expect("Ack of Factory B", ack(f.id));
  s.drop();
  await s.connected(2);
  await s.expect("Factory request again", request("Factory", 2));
  await s.expect("FloorLayout request again", request("FloorLayout", 2));
  await s.expect("Pipeline request for p2 again", request("Pipeline", 2, "p2"));
  await s.expect("Pipeline request for p3 again", request("Pipeline", 2, "p3"));
  await new Promise((resolve) => setTimeout(resolve, QUIET));
  return s.frames;
}

// --- the rpc.js client -------------------------------------------------------

async function runRpcJs(): Promise<Array<Frame>> {
  const { UiClient } = await import(rpcJs);
  const client = new UiClient(url);
  // The canvas's rule: one Pipeline stream per Factory box. A box that left
  // has its stream stopped, then each box that arrived gets one, in box order.
  const pipelines = new Map<string, string>();
  client.stream(
    "Factory",
    null,
    (value: any) => {
      const wanted = new Set(value.boxes.map((b: any) => b.project));
      for (const [project, id] of pipelines) {
        if (wanted.has(project)) continue;
        client.stop(id);
        pipelines.delete(project);
      }
      for (const b of value.boxes) {
        if (pipelines.has(b.project)) continue;
        pipelines.set(b.project, client.stream("Pipeline", { project: b.project, flow: "across" }, () => {}, () => {}));
      }
    },
    () => {},
  );
  client.stream("FloorLayout", null, () => {}, () => {});
  const cx = { sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) };
  const running = client.run(cx, () => {});
  try {
    return await scenario(fake.session);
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
    return { frames: await scenario(fake.session), log: "" };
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
  ["(a2) open FloorLayout, payload null", (f) => f.conn === 1 && f.message.tag === "FloorLayout"],
  ["(b) Ack every Chunk", (f) => f.message._tag === "Ack"],
  ["(c) open Pipeline for every box", (f) => f.conn === 1 && f.message.tag === "Pipeline" && ["p1", "p2"].includes(f.message.payload?.project)],
  [
    "(d) Interrupt the box that left, open the one that arrived",
    (f) => f.conn === 1 && (f.message._tag === "Interrupt" || (f.message.tag === "Pipeline" && f.message.payload?.project === "p3")),
  ],
  ["(e) reconnect asks again", (f) => f.conn === 2],
];

const show = (frames: Array<Frame>) => frames.map((f) => `${f.conn} ${JSON.stringify(f.message)}`);

let failed = false;
try {
  const herdr = await runRpcJs();
  fake.reset();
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

