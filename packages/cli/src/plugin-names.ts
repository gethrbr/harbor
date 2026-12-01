// The names a plugin install leaves on a machine. Core, because the free CLI
// still recognises and cleans up a plugin someone installed for Harbor cloud;
// building the plugins (`plugin-build.ts`) is Harbor cloud's.

/** The agents Harbor ships a plugin for, as `harbor init --plugin <agent>` takes them. */
export const PLUGIN_AGENTS = ['claude', 'codex', 'cursor'] as const;
export type PluginAgent = (typeof PLUGIN_AGENTS)[number];

/** The plugin's name, and so the prefix of its commands: `/harbor:login`. */
export const PLUGIN_NAME = 'harbor';
