/**
 * The plugin host's wire types: what its `Status` call answers. Browser-safe
 * (no Bun or Node imports), so a web page can read the plugin contract
 * (`foreman-plugins/contract`). The client that asks is `plugin-status.ts`.
 */
import { Schema as S } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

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
