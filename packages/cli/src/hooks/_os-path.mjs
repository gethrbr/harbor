// Paths the way the machine the hook runs on spells them.
//
// The guardrail hooks were written against POSIX paths: `/` separators, `startsWith('/')`
// for absolute, `$HOME` for the home folder, exact-case comparison. On Windows a path is
// `C:\Users\x\.harbor`, `\\server\share\x`, or (from Git Bash) `/c/Users/x`; the home is
// `%USERPROFILE%`; and `C:\Users\X\.Harbor` names the same folder as `c:\users\x\.harbor`.
// Every helper here answers for one platform, `process.platform` unless a test runs it under
// `withPlatform`, and on macOS and Linux each one answers exactly as the old code did.

import { posix, win32 } from 'node:path';

/** The platform a test asked for, or `null` for the real one. */
let PLATFORM_OVERRIDE = null;

/**
 * Runs `run` as if the hook were on `platform` (`'win32'`, `'darwin'`, `'linux'`). The test
 * seam: a Windows path can be judged on a Mac without a Windows machine. Not an env variable,
 * so nothing outside a test can switch it.
 */
export function withPlatform(platform, run) {
  const before = PLATFORM_OVERRIDE;
  PLATFORM_OVERRIDE = platform;
  try {
    return run();
  } finally {
    PLATFORM_OVERRIDE = before;
  }
}

/** The platform the hook answers for. */
export function hostPlatform() {
  return PLATFORM_OVERRIDE ?? process.platform;
}

/** Whether the hook answers for Windows. */
export function onWindows(platform = hostPlatform()) {
  return platform === 'win32';
}

/** `node:path` for the platform: `win32` on Windows, `posix` elsewhere. */
export function pathApi(platform = hostPlatform()) {
  return onWindows(platform) ? win32 : posix;
}

/** Git Bash's `/c/Users/x` and a URI's `/C:/Users/x`, both `C:\Users\x` (Windows only). */
function fromMsys(path) {
  const uri = /^\/([A-Za-z]):(?=[\\/]|$)/.exec(path);
  if (uri !== null) return `${uri[1].toUpperCase()}:${path.slice(3).replace(/\//g, '\\') || '\\'}`;
  const msys = /^\/([A-Za-z])(?=\/|$)/.exec(path);
  if (msys !== null) return `${msys[1].toUpperCase()}:${path.slice(2).replace(/\//g, '\\') || '\\'}`;
  return path;
}

/**
 * The home folder, read at call time. Elsewhere `$HOME` (`''` when unset), as before. On
 * Windows `HOME` is usually unset outside Git Bash, so `USERPROFILE` (and then
 * `HOMEDRIVE` + `HOMEPATH`) stand in, and a Git Bash `/c/Users/x` is read as `C:\Users\x`.
 */
export function homeNow(platform = hostPlatform()) {
  if (!onWindows(platform)) return process.env.HOME ?? '';
  const candidates = [
    process.env.HOME,
    process.env.USERPROFILE,
    process.env.HOMEDRIVE && process.env.HOMEPATH ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}` : undefined,
  ];
  const found = candidates.find((value) => typeof value === 'string' && value.trim() !== '');
  return found === undefined ? '' : fromMsys(found.trim());
}

/**
 * Whether `path` is absolute on the platform. Windows: a drive (`C:\`, `C:/`), a UNC share
 * (`\\server\share`), Git Bash's `/c/...`, or a root on the current drive (`\x`, `/x`).
 */
export function isAbsolutePath(path, platform = hostPlatform()) {
  if (typeof path !== 'string' || path === '') return false;
  if (!onWindows(platform)) return path.startsWith('/');
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]/.test(path);
}

/**
 * The Windows ways to name the home at the start of a word: `~`, `$HOME`, `${HOME}`,
 * `%USERPROFILE%`, `%HOMEDRIVE%%HOMEPATH%`, PowerShell's `$env:USERPROFILE` and
 * `${env:USERPROFILE}`, and `$HOME` (which PowerShell sets too). Case-insensitive, as both
 * shells read them. Each must be the whole word or be followed by a separator.
 */
const WINDOWS_HOME_PREFIX =
  /^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%|\$env:USERPROFILE|\$\{env:USERPROFILE\}|\$env:HOME|\$\{env:HOME\})(?=[\\/]|$)/i;

/** The POSIX ways: `~`, `$HOME` and `${HOME}`, as the old placer read them. */
const POSIX_HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/** `word` with a leading home spelling replaced by `home`, or unchanged. */
export function expandHome(word, home = homeNow(), platform = hostPlatform()) {
  if (typeof word !== 'string' || home === '') return word;
  const pattern = onWindows(platform) ? WINDOWS_HOME_PREFIX : POSIX_HOME_PREFIX;
  return word.replace(pattern, () => home);
}

/**
 * `path` made absolute against `base`. Elsewhere this is the old string join
 * (`${base}/${path}`, no `..` folded), so every POSIX answer stays the same. On Windows it is
 * `path.win32.resolve`, with Git Bash's `/c/...` read as `C:\...` and a home spelling expanded.
 */
export function absoluteOn(path, base, platform = hostPlatform()) {
  if (typeof path !== 'string' || path === '') return '';
  if (!onWindows(platform)) {
    if (path.startsWith('/')) return path;
    const trimmed = typeof base === 'string' && base !== '' ? base.replace(/\/+$/, '') : '';
    return trimmed === '' ? path : `${trimmed}/${path}`;
  }
  const expanded = fromMsys(expandHome(path, homeNow(platform), platform));
  const root = typeof base === 'string' && base !== '' ? fromMsys(base) : '';
  if (/^[A-Za-z]:[\\/]/.test(expanded) || /^[\\/]{2}/.test(expanded)) return win32.normalize(expanded);
  if (root === '' || !isAbsolutePath(root, platform)) return expanded;
  return win32.resolve(root, expanded);
}

/**
 * A path in the form a match is made on: Windows paths with `/` separators and lower-case,
 * since NTFS names are case-insensitive and either separator names the same file. Elsewhere
 * the path itself.
 */
export function matchForm(path, platform = hostPlatform()) {
  if (typeof path !== 'string' || !onWindows(platform)) return path;
  return path.replace(/\\/g, '/').toLowerCase();
}

/** Whether two paths name the same place, as the platform compares names. */
export function samePath(a, b, platform = hostPlatform()) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!onWindows(platform)) return a === b;
  return trimSep(matchForm(a, platform)) === trimSep(matchForm(b, platform));
}

/** A path without its trailing separators, a bare root kept. */
function trimSep(path) {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' || /^[a-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed;
}

/** Whether `child` is strictly inside `root`, as the platform compares names. */
export function isInside(child, root, platform = hostPlatform()) {
  if (typeof child !== 'string' || typeof root !== 'string') return false;
  if (!onWindows(platform)) {
    const sep = posix.sep;
    return child.startsWith(`${root === sep ? '' : root}${sep}`);
  }
  const top = trimSep(matchForm(root, platform));
  const below = matchForm(child, platform);
  return below.startsWith(top.endsWith('/') ? top : `${top}/`) && trimSep(below) !== top;
}

/** A file or folder name compared as the platform compares names. */
export function sameName(a, b, platform = hostPlatform()) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return onWindows(platform) ? a.toLowerCase() === b.toLowerCase() : a === b;
}
