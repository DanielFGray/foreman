/**
 * `/term?t=<address>` on the UI server: one hc terminal's output to a page's
 * card. The first message is the terminal's grid as JSON text
 * (`{"cols":…,"rows":…}`), so the card sizes itself before any output; then
 * the terminal's bytes, as they are written, as binary messages.
 *
 * The bytes come from `hc attach --observe`, which neither types into the
 * terminal nor resizes it, as the canvas's cards watch theirs. The route sits
 * behind the UI server's Origin and Host gate, like `/rpc`.
 */
import { Data, Effect, Schema as S, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Socket from "effect/socket/Socket";

export const TERM_PATH = "/term" as const;

/** The grid of one terminal, in cells. */
export const Grid = S.Struct({ cols: S.Int, rows: S.Int });
export type Grid = typeof Grid.Type;

/** An hc terminal address, as `hc events` names it (`t318`). */
const ADDRESS = /^[A-Za-z0-9_-]+$/;

/**
 * The grid of the terminal `address` in `hc events --json`'s first line, which
 * is the snapshot of every terminal. Undefined when the snapshot does not name
 * it, so the caller can refuse the stream.
 */
export const gridOf = (snapshot: string, address: string): Grid | undefined => {
  const newline = snapshot.indexOf("\n");
  const first = newline === -1 ? snapshot : snapshot.slice(0, newline);
  const terminals = S.decodeUnknownOption(
    S.fromJsonString(
      S.Struct({
        terminals: S.Array(S.Struct({ address: S.String, cols: S.Int, rows: S.Int })),
      }),
    ),
  )(first);
  if (terminals._tag === "None") return undefined;
  const found = terminals.value.terminals.find((terminal) => terminal.address === address);
  return found === undefined ? undefined : { cols: found.cols, rows: found.rows };
};

/** hc's snapshot does not name the terminal. */
export class TerminalNotFound extends Data.TaggedError("TerminalNotFound")<{
  readonly address: string;
}> {}

/** The terminal's grid, read from hc's snapshot. Fails when hc does not name it. */
const gridFromHc = Effect.fnUntraced(function* (address: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const grid = yield* Effect.scoped(
    Effect.gen(function* () {
      const process = yield* spawner.spawn(ChildProcess.make("hc", ["events", "--json"]));
      // The snapshot is the first line; hc keeps streaming events after it, so the read stops there.
      const firstLine = yield* Stream.decodeText(process.stdout).pipe(
        Stream.splitLines,
        Stream.take(1),
        Stream.runCollect,
      );
      return gridOf(firstLine.join("\n"), address);
    }),
  );
  if (grid === undefined) return yield* new TerminalNotFound({ address });
  return grid;
});

/**
 * Sends the terminal's grid, then its output, to the page until either side
 * closes. Closing the page's socket ends the `hc attach`. Whatever ends the
 * stream (a refused address, the terminal's end, the page leaving) closes the
 * socket, so the page sees the end rather than a silent card.
 */
const observe = Effect.fnUntraced(function* (socket: Socket.Socket, address: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const write = yield* socket.writer;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const grid = yield* gridFromHc(address);
      yield* write.write(JSON.stringify(grid));
      const attach = yield* spawner.spawn(
        ChildProcess.make("hc", ["attach", "--observe", address]),
      );
      yield* Effect.raceFirst(
        Stream.runForEach(attach.stdout, (bytes) => write.write(bytes)),
        Stream.runDrain(Socket.toStream(socket)),
      );
    }),
  ).pipe(
    Effect.catchCause((cause) => Effect.logWarning(`terminal ${address} stopped: ${cause}`)),
    Effect.ensuring(write.write(new Socket.CloseEvent(1000)).pipe(Effect.ignore)),
  );
});

/** The `/term` route: upgrades the request, then streams the terminal in the background. */
export const termRoute = HttpRouter.add(
  "GET",
  TERM_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const address = new URL(request.url, "http://127.0.0.1").searchParams.get("t") ?? "";
    if (!ADDRESS.test(address)) return HttpServerResponse.empty({ status: 400 });
    const socket = yield* Effect.orDie(request.upgrade);
    yield* observe(socket, address).pipe(Effect.forkDetach);
    return HttpServerResponse.empty();
  }),
);
