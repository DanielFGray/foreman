/** A stand-in for `foreman serve`, for tests of what connects to it. */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Layer, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { RpcGroup, RpcServer } from "effect/rpc";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "foreman/ui-contract";
import { layerUiSerialization } from "foreman/ui-serialization";

/** A factory reading with these alerts and nothing running. */
export const reading = (texts: ReadonlyArray<string>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  mode: "running",
  slots: 1,
  slotStalls: [],
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [],
  links: [],
  alerts: texts.map((text, i) => ({
    scope: "task",
    key: `t${i}`,
    project: i === 0 ? "foreman" : null,
    text,
    detail: null,
    actions: [],
  })),
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

/** A stand-in for foreman serve: only the Factory stream of its UI contract, one reading. */
export const fakeServe = (port: number, view: FactoryView) => {
  const group = RpcGroup.make(Factory);
  return HttpRouter.serve(
    RpcServer.layerHttp({ group, path: "/rpc", protocol: "websocket" }).pipe(
      Layer.provide(layerUiSerialization),
      Layer.provide(
        group.toLayer({ Factory: () => Stream.concat(Stream.make(view), Stream.never) }),
      ),
    ),
    { disableLogger: true },
  ).pipe(
    Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port })),
    Layer.provide(BunServices.layer),
  );
};
