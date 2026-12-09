// The environment `harbor app` saves in `launch.json` and the desktop app hands
// on to the CLI it runs. One list for both sides: the app drops any other name,
// so a variable such as NODE_OPTIONS in that file can never reach the CLI.

/** Variables `launch.json` may carry: where Harbor lives, its port, and PATH. */
export const LAUNCH_ENV = ['HARBOR_HOME', 'HARBOR_LOCAL_PORT', 'HARBOR_LOCAL_HOME', 'PATH'] as const;

export type LaunchEnvName = (typeof LAUNCH_ENV)[number];

/** True for a name `launch.json` may set. */
export function isLaunchEnvName(name: string): name is LaunchEnvName {
  return (LAUNCH_ENV as readonly string[]).includes(name);
}
