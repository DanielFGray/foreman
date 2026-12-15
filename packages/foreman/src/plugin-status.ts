/**
 * What the plugin host reports about its plugins, and the one call that asks
 * (`docs/design/plugins.md`, "Live authoring"). The `Status` call is part of
 * the plugin host's own RPC socket: the host answers from memory, so the
 * answer cannot lag or disagree with what the canvas shows. This module sits
 * here, not in `foreman-plugins`, because `foreman plugins status` is a
 * `foreman` command and `foreman-plugins` depends on `foreman`.
 */
import { BunSocket } from "@effect/platform-bun";
import { Duration, Effect, Layer } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Refused } from "./errors.ts";
import { StatusGroup } from "./plugin-status-contract.ts";

export {
  DEFAULT_PLUGIN_PORT,
  PluginPhase,
  PluginStatus,
  Status,
  StatusGroup,
} from "./plugin-status-contract.ts";

/** Ask the plugin host on `127.0.0.1:port` for its plugins; fail `Refused` when it does not answer. */
export const fetchPluginStatus = (port: number, wait: Duration.Input = "5 seconds") =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(StatusGroup);
    return yield* client.Status();
  }).pipe(
    Effect.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    ),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: wait,
      orElse: () =>
        Effect.fail(
          new Refused({
            detail: `no plugin host answered on 127.0.0.1:${port} within ${Duration.toSeconds(Duration.fromInputUnsafe(wait))}s`,
          }),
        ),
    }),
    Effect.catchTag("RpcClientError", (error) =>
      Effect.fail(new Refused({ detail: `plugin host on 127.0.0.1:${port}: ${error.message}` })),
    ),
  );
