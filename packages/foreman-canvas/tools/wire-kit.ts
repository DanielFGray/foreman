/**
 * What the wire checks share: a fake Effect RPC server on a free port that
 * logs every frame its client sends and plays a scenario to it, and the
 * herdr-app `websocket` module over Bun's WebSocket, so `rpc.js` runs here.
 */
import { uiSerialization } from "foreman/ui-serialization";

const serializer = uiSerialization.makeUnsafe();

export const TIMEOUT = 20_000;
export const QUIET = 800;

export type Frame = { conn: number; message: any };

// --- the fake server ---------------------------------------------------------

export class Session {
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
  // As the UI server writes its messages.
  send(message: unknown) {
    this.socket.send(serializer.encode(message) as string);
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

export const fake = {
  session: new Session(),
  reset() {
    this.session = new Session();
  },
};

export const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, srv) {
    return srv.upgrade(req) ? undefined : new Response("websocket only", { status: 400 });
  },
  websocket: {
    open: (ws) => fake.session.open(ws),
    message: (ws, text) => fake.session.frame(ws, String(text)),
  },
});
export const url = `ws://127.0.0.1:${server.port}/rpc`;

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

