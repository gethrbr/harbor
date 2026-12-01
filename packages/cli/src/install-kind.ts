/**
 * How this copy of harbor got onto the machine, and therefore what "update"
 * can mean here.
 *
 * `harbor init` hardlinks the hooks to the running binary, so
 * `npx harborloop@latest init` can leave new hooks beside an older `harbor` on
 * PATH. Classifying the install lets the CLI say the right thing: npm can
 * replace a package, and an `npx` cache cannot be updated. It reads path
 * shapes, not a package manager.
 */

export type InstallKind =
  /** A platform package under `node_modules`. `npm install` can replace it. */
  | 'npm'
  /** A transient `npx` cache. There is no install to update. */
  | 'npx'
  /** `dist/` or `tsx src/` in a checkout. `git pull`, not `npm`. */
  | 'source'
  /** Compiled, but somewhere none of the above describes. */
  | 'unknown';

/** The scope every platform package is published under. */
const PLATFORM_PACKAGE_PREFIX = '/node_modules/@gethrbr/harborloop-';

/**
 * @param execPath `process.execPath`. For the compiled build this IS harbor.
 * @param compiled `isCompiledBinary()`. Passed rather than imported so the
 *   classifier stays a pure function of two values and can be tested for every
 *   platform from any platform.
 */
export function classifyInstall(execPath: string, compiled: boolean): InstallKind {
  // Not the binary at all: this is `node dist/index.js` or `tsx src/index.ts`,
  // where `execPath` names the node that launched us and says nothing about
  // where harbor came from. Answering from that path would classify every
  // checkout by whichever node is on PATH.
  if (!compiled) return 'source';

  const path = execPath.replace(/\\/g, '/');

  // Order matters: an npx cache is `~/.npm/_npx/<hash>/node_modules/@gethrbr/...`,
  // INSIDE a `node_modules` path, so testing for the platform package first
  // would call it 'npm' and offer to `npm install -g` over an install that does
  // not exist.
  if (path.includes('/_npx/')) return 'npx';
  if (path.includes(PLATFORM_PACKAGE_PREFIX)) return 'npm';
  return 'unknown';
}
