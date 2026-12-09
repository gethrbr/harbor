// Where Gemini CLI keeps its files on this machine. One resolver, read by
// detection, the provider, the knowledge scan and the transcript reader, so
// there is one spelling of where Gemini lives.
//
// Gemini resolves its home from `GEMINI_CLI_HOME` before the OS home
// (packages/core/src/utils/paths.ts, v0.72), and everything else hangs off
// `<home>/.gemini`. On Windows that is `%USERPROFILE%\.gemini`. The variable is
// read at call time, so a test that sets it after import is honoured.

import { homedir } from 'node:os';
import { join } from 'node:path';

export interface GeminiPaths {
  /** `~/.gemini`, or `$GEMINI_CLI_HOME/.gemini`. */
  readonly geminiDir: string;
  /** The user settings file Harbor merges its hooks and MCP entry into. */
  readonly settingsFile: string;
  /** The global context file, `~/.gemini/GEMINI.md`. */
  readonly globalContext: string;
  /** `{"projects":{"/abs/path":"slug"}}`: which `tmp/<slug>` belongs to which folder. */
  readonly projectsFile: string;
  /** `tmp/<slug>/chats/*.jsonl` and `tmp/<slug>/memory/MEMORY.md` live here. */
  readonly tmpDir: string;
  /** The user skills root. */
  readonly skillsDir: string;
}

export function resolveGeminiPaths(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): GeminiPaths {
  const override = env['GEMINI_CLI_HOME']?.trim();
  const geminiDir = join(override ? override : home, '.gemini');
  return {
    geminiDir,
    settingsFile: join(geminiDir, 'settings.json'),
    globalContext: join(geminiDir, 'GEMINI.md'),
    projectsFile: join(geminiDir, 'projects.json'),
    tmpDir: join(geminiDir, 'tmp'),
    skillsDir: join(geminiDir, 'skills'),
  };
}
