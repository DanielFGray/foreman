// A client of foreman's UI contract (`src/ui-contract.ts`) over the UI
// server's WebSocket, speaking Effect RPC's JSON messages by hand: a mod
// cannot load foreman's modules, so it cannot use Effect's own client.
//
// The messages: the client sends `Request {id, tag, payload, headers}` and,
// for each `Chunk` of a stream, an `Ack` with that request's id, which lets
// the server send the next chunk. The server answers a call with one `Exit`,
// and a stream with `Chunk`s and, when it ends, an `Exit`. A `Defect` is a
// failure of the connection itself.
//
// Streams survive a reconnect: `run` sends each open stream's request again
// on every new socket, so a restarted `foreman serve` feeds the same views.
import { WebSocket } from "websocket";

// Where `foreman serve` listens unless a mod's `url` prop names another.
export const DEFAULT_URL = "ws://127.0.0.1:7341/rpc";

export class UiClient {
  constructor(url) {
    this.url = url;
    this.socket = null;
    // The write in flight; the next write starts after it.
    this.writing = Promise.resolve();
    this.next = 1;
    this.closed = false;
    // Open streams by request id: tag, payload and what each value is handed to.
    this.streams = new Map();
    // Calls waiting for their Exit, by request id.
    this.calls = new Map();
  }

  // Connects, and reconnects every 2 seconds after a loss, until `close`.
  // `onState` hears "live" on each connect and "lost: <why>" on each loss.
  //
  // herdr-app closes a socket that holds 8 messages nobody has read, so a read
  // must start as soon as the socket opens, and the handlers `receive` calls
  // must return quickly: the streams are asked for again without waiting on
  // each write (`send` keeps the writes in order), and slow work in a handler
  // belongs on a timer.
  async run(cx, onState) {
    while (!this.closed) {
      try {
        this.socket = await WebSocket.connect(this.url);
        onState("live");
        for (const [id, stream] of this.streams) this.request(id, stream.tag, stream.payload).catch(() => {});
        for (;;) this.receive(JSON.parse(String(await this.socket.read())));
      } catch (error) {
        this.socket = null;
        for (const call of this.calls.values()) call.reject(new Error("the connection closed"));
        this.calls.clear();
        if (this.closed) return;
        onState(`lost: ${reasonOf(error)}`);
        await cx.sleep(2000);
      }
    }
  }

  // Opens a stream; each value goes to `onValue`, and an end to `onEnd(reason)`.
  // Each connection asks for every stream not stopped, ended ones included.
  stream(tag, payload, onValue, onEnd) {
    const id = String(this.next++);
    this.streams.set(id, { tag, payload, onValue, onEnd });
    if (this.socket !== null) this.request(id, tag, payload).catch(() => {});
    return id;
  }

  // Ends a stream this client opened.
  stop(id) {
    if (!this.streams.delete(id) || this.socket === null) return;
    this.send({ _tag: "Interrupt", requestId: id }).catch(() => {});
  }

  // Runs one call: resolves with its value, rejects with the reason it failed.
  call(tag, payload) {
    if (this.socket === null)
      return Promise.reject(new Error("foreman's UI server is not connected"));
    const id = String(this.next++);
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.request(id, tag, payload).catch(reject);
    });
  }

  async close() {
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) await socket.close();
  }

  receive(message) {
    if (Array.isArray(message)) {
      for (const one of message) this.receive(one);
      return;
    }
    switch (message._tag) {
      case "Chunk": {
        const stream = this.streams.get(String(message.requestId));
        if (stream === undefined) return;
        // A failing handler is the view's bug, not the connection's: report it and read on.
        for (const value of message.values) {
          try {
            stream.onValue(value);
          } catch (error) {
            console.error(`${stream.tag} value: ${reasonOf(error)}`);
          }
        }
        this.send({ _tag: "Ack", requestId: message.requestId }).catch(() => {});
        return;
      }
      case "Exit": {
        const id = String(message.requestId);
        const call = this.calls.get(id);
        if (call !== undefined) {
          this.calls.delete(id);
          if (message.exit._tag === "Success") call.resolve(message.exit.value);
          else call.reject(new Error(causeReason(message.exit.cause)));
          return;
        }
        // An ended stream stays open on this client until `stop`, and the next
        // connection asks for it again: the end is the answer of the server
        // that sent it, and a server that restarts (on foreman's new code) may
        // answer what the old one refused.
        const stream = this.streams.get(id);
        if (stream === undefined) return;
        stream.onEnd(message.exit._tag === "Success" ? "ended" : causeReason(message.exit.cause));
        return;
      }
      case "Defect":
        throw new Error(reasonOf(message.defect));
    }
  }

  request(id, tag, payload) {
    return this.send({ _tag: "Request", id, tag, payload, headers: [] });
  }

  // herdr's socket stops when a second write starts before the first ends
  // ("actor stopped before completing the operation"), so writes go one at a time.
  send(message) {
    const socket = this.socket;
    if (socket === null) return Promise.reject(new Error("not connected"));
    const written = this.writing.then(() => socket.write(JSON.stringify(message)));
    this.writing = written.catch(() => {});
    return written;
  }
}

// The words a failed Exit's cause gives: a tagged error's detail or message,
// a defect, or an interruption.
export const causeReason = (cause) => {
  const reasons = (Array.isArray(cause) ? cause : [cause]).map((part) => {
    if (part?._tag === "Fail") return reasonOf(part.error);
    if (part?._tag === "Die") return reasonOf(part.defect);
    if (part?._tag === "Interrupt") return "interrupted";
    return reasonOf(part);
  });
  return reasons.join("; ") || "failed";
};

export const reasonOf = (error) => {
  if (typeof error === "string") return error;
  if (error === null || typeof error !== "object") return String(error);
  return error.detail ?? error.message ?? error.reason ?? JSON.stringify(error);
};
