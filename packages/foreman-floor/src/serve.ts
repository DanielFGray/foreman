/**
 * The floors of `foreman serve`, which this only reads: its client knows the
 * two streams the floor needs and none of the calls that change the fleet.
 */
import { BunSocket } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Option, Schema as S, Stream } from "effect";
import { RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import { Factory, Pipeline } from "foreman/ui-contract";
import { FloorState } from "./contract.ts";
import { chosenBox, floorOf, projectsOf } from "./floor-state.ts";

const Readings = RpcGroup.make(Factory, Pipeline);

const ServeUrl = Config.String("FOREMAN_SERVE_URL").pipe(
  Config.withDefault("ws://127.0.0.1:7341/rpc"),
);

const Protocol = Layer.unwrap(
  Effect.map(ServeUrl, (url) =>
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide([BunSocket.layerWebSocket(url), RpcSerialization.layerJson]),
    ),
  ),
);

/** serve restarts after each change to foreman that lands, so a drop is ordinary. */
const RETRY_DELAY = "2 seconds";

export class Floors extends Context.Service<Floors>()("foreman-floor/serve/Floors", {
  make: Effect.gen(function* () {
    const client = yield* RpcClient.make(Readings);
    // One reading of the factory, however many panes and commands look at it.
    const factory = yield* client
      .Factory()
      .pipe(Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }));

    const once = (project: Option.Option<string>) =>
      factory.pipe(
        Stream.map((view) => ({ view, box: chosenBox(view, project) })),
        // The drawing is asked for again only when another project is shown.
        Stream.changesWith(
          (a, b) =>
            Option.getOrNull(a.box)?.project === Option.getOrNull(b.box)?.project &&
            Option.isSome(b.box),
        ),
        Stream.switchMap(({ view, box }) =>
          Option.match(box, {
            onNone: () =>
              Stream.succeed<FloorState>({
                _tag: "NoProject",
                wanted: Option.getOrNull(project),
                projects: projectsOf(view),
              }),
            onSome: (chosen) =>
              Stream.zipLatestWith(
                factory,
                client.Pipeline({ project: chosen.project, flow: "across" }),
                (now, { drawing }): FloorState => ({
                  _tag: "Shown",
                  projects: projectsOf(now),
                  floor: floorOf(
                    now,
                    Option.getOrElse(chosenBox(now, project), () => chosen),
                    drawing,
                  ),
                }),
              ),
          }),
        ),
      );

    return {
      /** The floor of `project`, or of the first one: now, then at each change, over serve's restarts. */
      watch: (project: Option.Option<string>) =>
        once(project).pipe(
          Stream.catch(({ message }) =>
            Stream.concat(
              Stream.succeed<FloorState>({ _tag: "Lost", reason: message }),
              Stream.drain(Stream.fromEffect(Effect.sleep(RETRY_DELAY))),
            ),
          ),
          Stream.forever,
          Stream.changesWith(sameFloor),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Protocol));
}

const sameFloor = S.toEquivalence(FloorState);
