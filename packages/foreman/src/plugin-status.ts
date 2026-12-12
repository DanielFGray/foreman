/**
 * What the plugin host reports about its plugins, and the one call that asks
 * (`docs/design/plugins.md`, "Live authoring"). The `Status` call is part of
 * the plugin host's own RPC socket: the host answers from memory, so the
 * answer cannot lag or disagree with what the canvas shows. This module sits
 * here, not in `foreman-plugins`, because `foreman plugins status` is a
 * `foreman` command and `foreman-plugins` depends on `foreman`.
 */
import { BunSocket } from "@effect/platform-bun";
import { Duration, Effect, Layer, Schema as S } from "effect";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import { Refused } from "./errors.ts";

export const DEFAULT_PLUGIN_PORT = 7342;

export const PluginPhase = S.Literals(["waiting", "starting", "active", "failed"]);
export type PluginPhase = typeof PluginPhase.Type;

/** One plugin as the host sees it. */
export const PluginStatus = S.Struct({
  id: S.String,
  /** The running generation; null when no generation of this plugin ever loaded. */
  generation: S.NullOr(S.Int),
  phase: PluginPhase,
  /** Why this generation failed to activate. */
  error: S.NullOr(S.String),
  /**
   * Why the newest attempt to replace the running generation did not take: the
   * module did not load, or the new generation failed to activate. The running
   * generation stays. Null once an attempt takes.
   */
  loadError: S.NullOr(S.String),
  /**
   * The services it injects that nobody provides now, each with the loaded
   * plugin that declares it (null when none does). Empty unless `phase` is
   * `waiting`.
   */
  waitingFor: S.Array(S.Struct({ service: S.String, provider: S.NullOr(S.String) })),
});
export type PluginStatus = typeof PluginStatus.Type;

/** Every plugin the host knows, running or not. */
export const Status = Rpc.make("Status", { success: S.Array(PluginStatus) });

export const StatusGroup = RpcGroup.make(Status);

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
