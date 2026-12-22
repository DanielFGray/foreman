/** The floor in the page: runs there, and is trusted as the page is. */
import { Cause, Effect, Layer, Match, Option, Schedule, Schema as S, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import type { PageCode } from "trellis/panes/contract";
import { decodeProps, FloorApi, type FloorState } from "./contract.ts";
import { drawFloor } from "./draw.ts";
import "./page.css";

const page: PageCode = ({ element, base, props, setProps, terminal }) => {
  // Props that do not decode throw, and the pane shows the reason.
  const shown = Effect.runSync(decodeProps(props));
  const drawing = drawFloor(element, {
    terminal,
    pick: (name) => setProps({ project: name }),
    camera: rememberedCamera(`foreman-floor ${shown.project ?? ""}`),
  });
  // Page code is an entry point of its own, so it runs its own effects.
  const stop = Effect.runCallback(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(FloorApi);
      yield* Stream.runForEach(client.floor(shown), (state) =>
        Effect.sync(() => show(drawing, state)),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide([Socket.layerWebSocket(base), RpcSerialization.layerJson]),
          Layer.provide(Socket.layerWebSocketConstructorGlobal),
        ),
      ),
      // The plugin half went away with its generation: ask the next one. The
      // floor stays up, under the reason, until the next one answers.
      Effect.tapCause((cause) =>
        Effect.sync(() =>
          drawing.note(
            `the floor's plugin does not answer: ${Cause.prettyErrors(cause)[0]?.message ?? "stopped"}`,
          ),
        ),
      ),
      Effect.retry(Schedule.spaced("500 millis")),
    ),
  );
  return () => {
    stop();
    drawing.dispose();
  };
};

export default page;

const show = (drawing: ReturnType<typeof drawFloor>, state: FloorState) =>
  Match.valueTags(state, {
    Shown: ({ floor, projects }) => {
      drawing.projects(projects, floor.project);
      drawing.floor(floor);
      drawing.note(floor.problems.join("; "));
    },
    NoProject: ({ wanted, projects }) => {
      drawing.projects(projects, wanted ?? "");
      drawing.note(
        wanted === null ? "No project on the floor." : `foreman has no project ${wanted}.`,
      );
    },
    // The last floor stays, under the reason it no longer changes.
    Lost: ({ reason }) => drawing.note(`foreman serve does not answer: ${reason}`),
  });

const CameraText = S.fromJsonString(
  S.Struct({ at: S.Struct({ x: S.Finite, y: S.Finite }), zoom: S.Finite }),
);

/** Where this tab last looked, so newer page code and a page reload open there again. */
const rememberedCamera = (key: string) => ({
  read: () =>
    Option.flatMap(
      Option.fromNullOr(sessionStorage.getItem(key)),
      S.decodeUnknownOption(CameraText),
    ),
  write: (camera: typeof CameraText.Type) =>
    sessionStorage.setItem(key, S.encodeSync(CameraText)(camera)),
});
