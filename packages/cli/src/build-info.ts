/**
 * The CLI's own version, and where it comes from in each of the two builds.
 *
 * The `tsc` build reads `package.json` beside `dist`. The compiled build has no
 * `package.json` (it would resolve inside bun's virtual filesystem), so the
 * version is baked in with `bun build --define`. The build script feeds that
 * value from `package.json`, so the two cannot drift, and the baked value is
 * only preferred, never required.
 */

// Replaced textually at compile time by `bun build --define`. Left undeclared
// at runtime in the `tsc` build, which is safe only because `typeof` is the one
// operator that does not throw on an undeclared identifier.
declare const __HARBOR_VERSION__: string | undefined;

/**
 * The version fixed at compile time, or `undefined` when this is not a compiled
 * binary and the caller should fall back to reading `package.json`.
 */
export function bakedVersion(): string | undefined {
  return typeof __HARBOR_VERSION__ === 'string' && __HARBOR_VERSION__.length > 0
    ? __HARBOR_VERSION__
    : undefined;
}

// Replaced at compile time alongside the version. A define is used rather than
// sniffing `import.meta.url` for `/$bunfs/` because a bundled module's
// `import.meta.url` is not guaranteed to carry that prefix, and the answer to
// "am I the binary" decides whether the installer writes files or hardlinks.
// A guess there installs the wrong thing on every machine.
declare const __HARBOR_COMPILED__: boolean | undefined;

/** True when running from a `bun build --compile` binary. */
export function isCompiledBinary(): boolean {
  return typeof __HARBOR_COMPILED__ === 'boolean' && __HARBOR_COMPILED__;
}
