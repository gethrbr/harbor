// The desktop app's own settings: what only this Mac's app needs to know,
// kept in Electron's userData folder, never in Harbor's home.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface DesktopSettings {
  /** "Open files in": the editor's app name, one of `findEditors`. */
  editor?: string;
}

const FILE = 'settings.json';

/** The saved settings, or none when the file is missing or not ours. */
export function readSettings(dir: string): DesktopSettings {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, FILE), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const editor = (parsed as { editor?: unknown }).editor;
    return typeof editor === 'string' ? { editor } : {};
  } catch {
    return {};
  }
}

export function writeSettings(dir: string, settings: DesktopSettings): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FILE), `${JSON.stringify(settings, null, 2)}\n`);
}
