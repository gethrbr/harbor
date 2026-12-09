// Bundles the main process and the preload into dist/ as CommonJS.
//
// Bundled, so the app ships no node_modules: `diff` and the CLI modules the
// main process reuses (paths, endpoints, the saved sign-in, the "Report a
// problem" link) are inlined. The preload must be one file: a sandboxed preload
// can require only `electron`.

import { readFileSync } from 'node:fs';

import { build } from 'esbuild';

// The CLI modules read their version from a `package.json` beside them, which a
// bundle does not have. Bake this app's version in, as the CLI's compiled build
// does, so "Report a problem" names the Harbor version.
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const shared = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  define: { __HARBOR_VERSION__: JSON.stringify(version) },
  logLevel: 'warning',
};

await build({ ...shared, entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs' });
await build({ ...shared, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs' });
