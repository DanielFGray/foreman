/**
 * What a plugin imports from the host: `import { definePlugin } from
 * "foreman-plugins/plugin"`. The development folder links this package into
 * each plugin, so this is the one copy the host itself runs.
 */
export { definePlugin, pluginService } from "./plugin-host.ts";
export type {
  CommandSpec,
  PluginContext,
  PluginDefinition,
  PluginService,
  RegisteredCommand,
} from "./plugin-host.ts";
export { Factory, TaskActions, TaskGraphs } from "./foreman-client.ts";
export type { TaskActionFailed, TaskActionRunner } from "./foreman-client.ts";
export { LadderEditor } from "./foreman-ladder.ts";
export { Tracker } from "./foreman-tracker.ts";
export {
  Attach,
  FocusTerminal,
  PanTo,
  PanToPoint,
  PanToTask,
  RunAction,
  Select,
  viewFor,
  viewOf,
} from "./views.ts";
export type { Selectable } from "./contract.ts";
export type { CameraView, CanvasSink, FloorView, RoomView, Slot, ViewSpec } from "./views.ts";
export { component } from "./vocabulary.ts";
