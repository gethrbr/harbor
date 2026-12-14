// A project's own icon for the Threads page (founder, 2026-12-14: chats from
// two projects looked alike, so work went to the wrong chat). The page asks
// for one folder's icon (`harbor:project-icon`); this looks for the site icon
// the repo already ships (public/icon.svg, app/favicon.ico and the like, at
// the root or one package down) and answers it as a data URL. It only reads,
// only files with an icon's name and type, and only small ones.

import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';

export type ProjectIconReply =
  | { ok: true; dataUrl: string | null }
  | { ok: false; error: string };

/** The folders a web project keeps its site icon in, the root first. */
const ICON_DIRS = ['public', 'app', 'src/app', 'static', 'assets', ''];
/** Monorepo folders whose packages are looked in, one level down. */
const PACKAGE_DIRS = ['packages', 'apps'];
/** Names in the order they are tried: a vector icon is crisp at 16px. */
const ICON_NAMES = [
  'icon.svg',
  'favicon.svg',
  'logo.svg',
  'icon.png',
  'favicon.png',
  'apple-touch-icon.png',
  'favicon.ico',
];
const MAX_BYTES = 256 * 1024;

const MIME: Readonly<Record<string, string>> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function isSmallFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0 && info.size <= MAX_BYTES;
  } catch {
    return false; // Not there: try the next name.
  }
}

async function firstIconIn(base: string): Promise<string | null> {
  for (const dir of ICON_DIRS) {
    for (const name of ICON_NAMES) {
      const path = join(base, dir, name);
      if (await isSmallFile(path)) return path;
    }
  }
  return null;
}

async function packagesOf(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of PACKAGE_DIRS) {
    try {
      const entries = await readdir(join(root, dir), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.'))
          found.push(join(root, dir, entry.name));
      }
    } catch {
      // No such folder: not a monorepo of this shape.
    }
  }
  // A package named like the site comes first, so the app's icon beats a tool's.
  const rank = (path: string): number =>
    /(frontend|web|site|app|landing)$/.test(path) ? 0 : 1;
  return found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** The icon file the folder's project ships, or null. */
export async function findProjectIcon(cwd: string): Promise<string | null> {
  const atRoot = await firstIconIn(cwd);
  if (atRoot) return atRoot;
  for (const pkg of await packagesOf(cwd)) {
    const found = await firstIconIn(pkg);
    if (found) return found;
  }
  return null;
}

/** Answers the page's `harbor:project-icon`: the icon as a data URL, or null when the project has none. */
export async function readProjectIcon(
  request: unknown,
): Promise<ProjectIconReply> {
  const cwd =
    typeof request === 'object' && request !== null
      ? (request as { cwd?: unknown }).cwd
      : undefined;
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) {
    return {
      ok: false,
      error:
        'Harbor needs the full path of the project folder to find its icon.',
    };
  }
  try {
    const path = await findProjectIcon(cwd);
    if (!path) return { ok: true, dataUrl: null };
    const mime = MIME[extname(path).toLowerCase()];
    if (!mime) return { ok: true, dataUrl: null };
    const bytes = await readFile(path);
    return {
      ok: true,
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Harbor could not read the project's icon: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
