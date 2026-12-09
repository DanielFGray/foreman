/**
 * What a plugin imports from the host: `import { definePlugin } from
 * "foreman-plugins/plugin"`. The development folder links this package into
 * each plugin, so this is the one copy the host itself runs.
 */
export { definePlugin, pluginService } from "./plugin-host.ts";
export type { PluginContext, PluginDefinition, PluginService } from "./plugin-host.ts";
export { Factory } from "./foreman-client.ts";
export { Attach, FocusTerminal, PanTo, viewOf } from "./views.ts";
export type { Slot, ViewSpec } from "./views.ts";
export { component } from "./vocabulary.ts";
