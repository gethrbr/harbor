// Where OpenCode keeps its files on this machine. One resolver, read by
// detection, the provider, the knowledge scan and the transcript reader.
//
// OpenCode uses XDG folders on every OS, Windows included
// (util/src/global-roots.ts, v2.4): config in `$XDG_CONFIG_HOME/opencode` or
// `~/.config/opencode` (moved whole by `OPENCODE_CONFIG_DIR`), data in
// `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`, and its sessions in the
// SQLite file `opencode.db` there (moved by `OPENCODE_DB`). Variables are read
// at call time.

import { isAbsolute, join } from 'node:path';

export interface OpenCodePaths {
  /** `~/.config/opencode`: global `AGENTS.md`, `opencode.json(c)`, `plugins/`, `skills/`. */
  readonly configDir: string;
  /** The global rules file. */
  readonly globalAgentsMd: string;
  /** Where OpenCode loads global plugins from on its own. */
  readonly pluginsDir: string;
  /** The global skills root. */
  readonly skillsDir: string;
  /** `~/.local/share/opencode`. */
  readonly dataDir: string;
  /** The sessions database. */
  readonly dbFile: string;
}

export function resolveOpenCodePaths(home: string, env: NodeJS.ProcessEnv = process.env): OpenCodePaths {
  const configOverride = env['OPENCODE_CONFIG_DIR']?.trim();
  const xdgConfig = env['XDG_CONFIG_HOME']?.trim();
  const configDir = configOverride
    ? configOverride
    : join(xdgConfig ? xdgConfig : join(home, '.config'), 'opencode');
  const xdgData = env['XDG_DATA_HOME']?.trim();
  const dataDir = join(xdgData ? xdgData : join(home, '.local', 'share'), 'opencode');
  const db = env['OPENCODE_DB']?.trim();
  return {
    configDir,
    globalAgentsMd: join(configDir, 'AGENTS.md'),
    pluginsDir: join(configDir, 'plugins'),
    skillsDir: join(configDir, 'skills'),
    dataDir,
    // A relative `OPENCODE_DB` is a name inside the data folder, as OpenCode joins it.
    dbFile: db ? (isAbsolute(db) || db === ':memory:' ? db : join(dataDir, db)) : join(dataDir, 'opencode.db'),
  };
}
