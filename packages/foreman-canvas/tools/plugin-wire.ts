#!/usr/bin/env bun
/**
 * Check: the canvas's plugin client sends the same request JSON as the herdr
 * floor's `herdr/factory/rpc.js` for the plugin contract's `Views` stream and
 * `Event` call, against one fake plugin host, and its `Event` payload is one
 * the contract's own Schema accepts.
 *
 * The host plays the same scenario to each client and logs every frame the
 * client sends:
 *   1. on the Views request, a Chunk of the recorded session's first two
 *      frames (Opened, then the Patch that builds a counter and its button);
 *   2. after the Ack and the Event call for the button, an Exit with true;
 *   3. a Chunk of the rest of the session, to which the client Acks.
 *
 * rpc.js stands in for the canvas's rule: the first Patch that makes a node
 * listen for "click" is followed by one click Event on that node. The canvas
 * runs headless in Godot (`tests/plugin_wire.gd`) and clicks the button it
 * built. The two logs must be deep-equal, frame by frame.
 *
 * Usage: bun tools/plugin-wire.ts  (exits 1 on any difference)
 */
import { Schema as S } from "effect";
import { Event } from "foreman-plugins/src/contract.ts";
import { fake, QUIET, server, url, type Frame, type Session } from "./wire-kit.ts";

const here = new URL("..", import.meta.url).pathname;
const rpcJs = new URL("../../foreman/herdr/factory/rpc.js", import.meta.url).pathname;
const recorded: any[] = await Bun.file(new URL("../tests/fixtures/plugin-frames.json", import.meta.url)).json();

const request = (tag: string) => (f: Frame) => f.message._tag === "Request" && f.message.tag === tag;
const ack = (id: string) => (f: Frame) => f.message._tag === "Ack" && f.message.requestId === id;

async function scenario(s: Session) {
  await s.connected(1);
  const views = await s.expect("Views request", request("Views"));
  s.send({ _tag: "Chunk", requestId: views.id, values: recorded.slice(0, 2) });
  await s.expect("Ack of the first chunk", ack(views.id));
  const event = await s.expect("Event call", request("Event"));
  s.send({ _tag: "Exit", requestId: event.id, exit: { _tag: "Success", value: true } });
  s.send({ _tag: "Chunk", requestId: views.id, values: recorded.slice(2) });
  await s.expect("Ack of the second chunk", ack(views.id));
  await new Promise((resolve) => setTimeout(resolve, QUIET));
  return s.frames;
}

/** The first node a Patch makes listen for "click", from the frames sent so far. */
const clickable = (frame: any): number | undefined =>
  frame._tag === "Patch" ? frame.ops.find((op: any) => op._tag === "Listen" && op.events.includes("click"))?.id : undefined;

async function runRpcJs(): Promise<Array<Frame>> {
  const { UiClient } = await import(rpcJs);
  const client = new UiClient(url);
  let clicked = false;
  client.stream(
    "Views",
    null,
    (frame: any) => {
      const node = clickable(frame);
      if (node === undefined || clicked) return;
      clicked = true;
      // After the Ack, as the canvas's click comes on a later frame.
      setTimeout(() => client.call("Event", { view: frame.view, node, event: "click", payload: {} }), 50);
    },
    () => {},
  );
  const cx = { sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) };
  const running = client.run(cx, () => {});
  try {
    return await scenario(fake.session);
  } finally {
    await client.close();
    await running;
  }
}

async function runCanvas(): Promise<Array<Frame>> {
  const godot = Bun.spawn(
    ["godot", "--headless", "--path", here, "--script", "res://tests/plugin_wire.gd", "--", `--plugins-url=${url}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    return await scenario(fake.session);
  } catch (error) {
    godot.kill();
    const log = (await new Response(godot.stdout).text()) + (await new Response(godot.stderr).text());
    throw new Error(`${(error as Error).message}\n--- godot output ---\n${log}`);
  } finally {
    godot.kill();
  }
}

const show = (frames: Array<Frame>) => frames.map((f) => `${f.conn} ${JSON.stringify(f.message)}`);

let failed = false;
try {
  const herdr = await runRpcJs();
  fake.reset();
  const canvas = await runCanvas();

  const left = show(herdr);
  const right = show(canvas);
  const width = Math.max(...left.map((l) => l.length), 10);
  console.log(`${"rpc.js".padEnd(width)}  │ canvas`);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const mark = Bun.deepEquals(herdr[i], canvas[i]) ? " " : "≠";
    console.log(`${(left[i] ?? "").padEnd(width)} ${mark}│ ${right[i] ?? ""}`);
  }
  console.log();

  const same = canvas.length > 0 && Bun.deepEquals(herdr, canvas);
  if (!same) failed = true;
  console.log(`${same ? "same" : "DIFFERENT"}  every frame, in order  (${herdr.length} vs ${canvas.length})`);

  const sent = canvas.find((f) => f.message.tag === "Event")?.message.payload;
  const accepted = S.is(S.toCodecJson(Event.payloadSchema))(sent);
  const expected = Bun.deepEquals(sent, { view: "spike/counter#1", node: 4, event: "click", payload: {} });
  if (!accepted || !expected) failed = true;
  console.log(`${accepted && expected ? "same" : "DIFFERENT"}  the Event payload is the contract's, for the button's node`);
} catch (error) {
  failed = true;
  console.error(`plugin wire check failed: ${(error as Error).message}`);
} finally {
  server.stop(true);
}
process.exit(failed ? 1 : 0);
