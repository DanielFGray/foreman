#!/usr/bin/env bun
/**
 * Check: the canvas's plugin client sends the same request JSON as the herdr
 * floor's `packages/foreman-herdr/factory/rpc.js` for the plugin contract's `Views` stream and
 * `Event` call, against one fake plugin host, and each `Event` payload is one
 * the contract's own Schema accepts.
 *
 * The host plays the same scenario to each client and logs every frame the
 * client sends. A scenario is a recorded session (`tests/fixtures`):
 *   1. on the Views request, a Chunk of its first two frames (Opened, then
 *      the Patch that builds the view);
 *   2. after the Ack, one Event call for each event the Patch's nodes listen
 *      for, each answered by an Exit with true;
 *   3. a Chunk of the rest of the session (more Patches, the Commands, Closed),
 *      to which the client Acks.
 *
 * rpc.js stands in for the canvas's rule: the first Patch that makes nodes
 * listen is followed by one Event for each event, in Listen order, with the
 * payload of the operator's action (PAYLOADS). The canvas runs headless in
 * Godot (`tests/plugin_wire.gd`) and operates the controls it built. The two
 * logs must be deep-equal, frame by frame.
 *
 * Scenarios: the counter (a button), and the vocabulary (every tag, every
 * Command).
 *
 * Usage: bun tools/plugin-wire.ts  (exits 1 on any difference)
 */
import { Schema as S } from "effect";
import { Actions, Camera, Event, Floor, Focus, Room, Selection } from "foreman-plugins/contract";
import { fake, QUIET, server, url, type Frame, type Session } from "./wire-kit.ts";

const here = new URL("..", import.meta.url).pathname;
const rpcJs = new URL("../../foreman-herdr/factory/rpc.js", import.meta.url).pathname;
const fixture = (name: string): Promise<any[]> =>
  Bun.file(new URL(`../tests/fixtures/${name}`, import.meta.url)).json();

/** What the operator's action sends for each event; `tests/plugin_wire.gd` does the same. */
const PAYLOADS: Record<string, unknown> = {
  click: {},
  change: { value: "term-2" },
  submit: { value: "term-2" },
  select: { index: 1 },
};

/** The Listen ops, in order, of the first Patch that makes any node listen. */
const listening = (frames: any[]): any[] =>
  frames
    .filter((frame) => frame._tag === "Patch")
    .map((frame) => frame.ops.filter((op: any) => op._tag === "Listen" && op.events.length > 0))
    .find((ops) => ops.length > 0) ?? [];

/** The Events the client is expected to send for a session, in order. */
const expectedEvents = (recorded: any[]) =>
  listening(recorded).flatMap((op) =>
    op.events.map((event: string) => ({ view: recorded[0].view, node: op.id, event, payload: PAYLOADS[event] })),
  );

const request = (tag: string) => (f: Frame) => f.message._tag === "Request" && f.message.tag === tag;
const ack = (id: string) => (f: Frame) => f.message._tag === "Ack" && f.message.requestId === id;

async function scenario(s: Session, recorded: any[]) {
  await s.connected(1);
  const views = await s.expect("Views request", request("Views"));
  s.send({ _tag: "Chunk", requestId: views.id, values: recorded.slice(0, 2) });
  await s.expect("Ack of the first chunk", ack(views.id));
  for (const { event } of expectedEvents(recorded)) {
    const call = await s.expect(`Event call (${event})`, request("Event"));
    s.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success", value: true } });
  }
  s.send({ _tag: "Chunk", requestId: views.id, values: recorded.slice(2) });
  await s.expect("Ack of the second chunk", ack(views.id));
  await new Promise((resolve) => setTimeout(resolve, QUIET));
  return s.frames;
}

async function runRpcJs(recorded: any[]): Promise<Array<Frame>> {
  const { UiClient } = await import(rpcJs);
  const client = new UiClient(url);
  let fired = false;
  client.stream(
    "Views",
    null,
    (frame: any) => {
      if (fired || frame._tag !== "Patch") return;
      const ops = listening([frame]);
      if (ops.length === 0) return;
      fired = true;
      // After the Ack, as the canvas's events come on a later frame.
      setTimeout(() => {
        for (const op of ops)
          for (const event of op.events)
            client.call("Event", { view: frame.view, node: op.id, event, payload: PAYLOADS[event] });
      }, 50);
    },
    () => {},
  );
  const cx = { sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) };
  const running = client.run(cx, () => {});
  try {
    return await scenario(fake.session, recorded);
  } finally {
    await client.close();
    await running;
  }
}

async function runCanvas(recorded: any[]): Promise<Array<Frame>> {
  const godot = Bun.spawn(
    ["godot", "--headless", "--path", here, "--script", "res://tests/plugin_wire.gd", "--", `--plugins-url=${url}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    return await scenario(fake.session, recorded);
  } catch (error) {
    godot.kill();
    const log = (await new Response(godot.stdout).text()) + (await new Response(godot.stderr).text());
    throw new Error(`${(error as Error).message}\n--- godot output ---\n${log}`);
  } finally {
    godot.kill();
  }
}

/** The frames with each Request's id replaced by its place among the Requests, and the ids that refer to it too. */
const renumbered = (frames: Array<Frame>): Array<Frame> => {
  const ids = new Map<string, string>();
  for (const f of frames)
    if (f.message._tag === "Request" && !ids.has(f.message.id)) ids.set(f.message.id, String(ids.size + 1));
  return frames.map((f) => ({
    ...f,
    message: {
      ...f.message,
      ...(f.message._tag === "Request" ? { id: ids.get(f.message.id) } : {}),
      ...(f.message.requestId !== undefined ? { requestId: ids.get(f.message.requestId) ?? f.message.requestId } : {}),
    },
  }));
};

const show = (frames: Array<Frame>) => frames.map((f) => `${f.conn} ${JSON.stringify(f.message)}`);

let failed = false;
try {
  for (const name of ["plugin-frames.json", "plugin-vocabulary.json"]) {
    const recorded = await fixture(name);
    fake.reset();
    const herdr = await runRpcJs(recorded);
    fake.reset();
    const everything = await runCanvas(recorded);
    // Where the camera rests, and what is selected and what the floor and camera show, are the
    // canvas's own business, not part of the floor's session: those calls are
    // checked against the contract below.
    const own = ["Focus", "Selection", "Floor", "Camera", "Room", "Actions"];
    // Those calls take request ids too, so the rest are numbered again, in order.
    const canvas = renumbered(everything.filter((f) => !own.includes(f.message.tag)));

    const left = show(herdr);
    const right = show(canvas);
    const width = Math.max(...left.map((l) => l.length), 10);
    console.log(`${name}\n${"rpc.js".padEnd(width)}  │ canvas`);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const mark = Bun.deepEquals(herdr[i], canvas[i]) ? " " : "≠";
      console.log(`${(left[i] ?? "").padEnd(width)} ${mark}│ ${right[i] ?? ""}`);
    }
    console.log();

    const same = canvas.length > 0 && Bun.deepEquals(herdr, canvas);
    if (!same) failed = true;
    console.log(`${same ? "same" : "DIFFERENT"}  every frame, in order  (${herdr.length} vs ${canvas.length})`);

    const sent = canvas.filter((f) => f.message.tag === "Event").map((f) => f.message.payload);
    const accepted = sent.every((payload) => S.is(S.toCodecJson(Event.payloadSchema))(payload));
    const expected = Bun.deepEquals(sent, expectedEvents(recorded));
    if (!accepted || !expected) failed = true;
    console.log(`${accepted && expected ? "same" : "DIFFERENT"}  the ${sent.length} Event payload(s) are the contract's, for the nodes the Patch made listen`);

    const focuses = everything.filter((f) => f.message.tag === "Focus").map((f) => f.message.payload);
    const focusOk = focuses.every((payload) => S.is(S.toCodecJson(Focus.payloadSchema))(payload));
    if (!focusOk) failed = true;
    console.log(`${focusOk ? "same" : "DIFFERENT"}  the ${focuses.length} Focus payload(s) are the contract's`);

    for (const [tag, call] of [["Selection", Selection], ["Floor", Floor], ["Camera", Camera], ["Room", Room], ["Actions", Actions]] as const) {
      const sent = everything.filter((f) => f.message.tag === tag).map((f) => f.message.payload);
      const ok = sent.every((payload) => S.is(S.toCodecJson(call.payloadSchema))(payload));
      // The canvas publishes its keymap when it connects: none sent is a break.
      const present = tag !== "Actions" || sent.length > 0;
      if (!ok || !present) failed = true;
      console.log(`${ok && present ? "same" : "DIFFERENT"}  the ${sent.length} ${tag} payload(s) are the contract's`);
    }
  }
} catch (error) {
  failed = true;
  console.error(`plugin wire check failed: ${(error as Error).message}`);
} finally {
  server.stop(true);
}
process.exit(failed ? 1 : 0);
