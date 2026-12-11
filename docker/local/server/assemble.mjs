// Lays out `harborloop-server`, the local edition's server as an npm package,
// from a clean build. Run by the Dockerfile's `server` stage, never on a
// checkout, whose dist folders can hold stale files.
//
//   node docker/local/server/assemble.mjs <out-dir> <version> <model-dir>
//
// Dependencies are the backend's, the MCP server's and @harbor/ai's, merged at
// this lockfile's versions. The Prisma client and Postgres are made on the
// user's machine, because they are per system.
//
// Layout:
//   launcher.mjs              prepare | run (the CLI starts it, detached)
//   backend/                  package.json, dist, prisma (generate), prisma-local (migrate)
//   mcp-server/               package.json, dist
//   web/                      the local web app
//   models/                   the search model, so nothing is fetched at run time
//   node_modules/@harbor/ai   bundled: it is not on npm

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [out, version, modelDir] = process.argv.slice(2);
if (!out || !version || !modelDir) {
  console.error('usage: assemble.mjs <out-dir> <version> <model-dir>');
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const app = process.cwd();
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const lock = readJson(join(app, 'package-lock.json'));

/**
 * Added on top of the workspaces' own: what only the native edition runs. The
 * embedding runtime's version comes from the image's own pin
 * (docker/local/embed/package.json), so the image and this package cannot drift.
 */
const EMBED_DEPENDENCIES = readJson(join(here, '..', 'embed', 'package.json')).dependencies;
const NATIVE_DEPENDENCIES = {
  'embedded-postgres': '17.12.0-beta.19',
  '@huggingface/transformers': EMBED_DEPENDENCIES['@huggingface/transformers'],
};

function installedVersion(workspace, name) {
  const entry = lock.packages[`packages/${workspace}/node_modules/${name}`] ?? lock.packages[`node_modules/${name}`];
  if (!entry?.version) throw new Error(`${name} (from ${workspace}) is not in package-lock.json`);
  // A dependency taken from a tarball URL (xlsx) keeps its URL: it is not on npm.
  return entry.resolved && !entry.resolved.startsWith('https://registry.npmjs.org/') ? entry.resolved : entry.version;
}

const dependencies = {};
for (const workspace of ['backend', 'mcp-server', 'ai']) {
  const manifest = readJson(join(app, 'packages', workspace, 'package.json'));
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (name === '@harbor/ai') continue;
    const wanted = installedVersion(workspace, name);
    const had = dependencies[name];
    // Two workspaces on different versions: the backend's wins. Only dotenv
    // differs today, and @harbor/ai does not load it.
    if (had !== undefined && had !== wanted && workspace === 'ai') continue;
    if (had !== undefined && had !== wanted) throw new Error(`${name}: ${had} and ${wanted} both wanted`);
    dependencies[name] = wanted;
  }
}
Object.assign(dependencies, NATIVE_DEPENDENCIES, { '@harbor/ai': '1.0.0' });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const copy = (from, to) => {
  if (!existsSync(join(app, from))) throw new Error(`${from} is missing; build first`);
  cpSync(join(app, from), join(out, to), { recursive: true });
};

// The backend: CommonJS, paths already rewritten by tsc-alias.
copy('packages/backend/dist', 'backend/dist');
writeFileSync(join(out, 'backend/package.json'), JSON.stringify({ name: '@harbor/backend', private: true, type: 'commonjs' }, null, 2));
// Prisma's client is generated for this machine only, from the schema this
// build compiled against: in the private repo the whole schema (its code names
// cloud models too), in the public copy the core schema alone (no cloud.prisma).
copy('packages/backend/prisma/schema.prisma', 'backend/prisma/schema.prisma');
if (existsSync(join(app, 'packages/backend/prisma/cloud.prisma'))) {
  copy('packages/backend/prisma/cloud.prisma', 'backend/prisma/cloud.prisma');
}
const schemaFile = join(out, 'backend/prisma/schema.prisma');
const schema = readFileSync(schemaFile, 'utf8');
const nativeOnly = schema.replace(/binaryTargets\s*=\s*\[[^\]]*\]/, 'binaryTargets = ["native"]');
if (nativeOnly === schema) throw new Error('schema.prisma has no binaryTargets line to narrow');
writeFileSync(schemaFile, nativeOnly);
// The database is made from the local baseline, not the full migration history.
copy('packages/backend/prisma-local/migrations', 'backend/prisma-local/migrations');
copy('packages/backend/prisma-local/core.snapshot.prisma', 'backend/prisma-local/schema.prisma');

copy('packages/mcp-server/dist', 'mcp-server/dist');
writeFileSync(join(out, 'mcp-server/package.json'), JSON.stringify({ name: '@harbor/mcp-server', private: true, type: 'module' }, null, 2));

copy('packages/frontend/build/client', 'web');

// @harbor/ai, bundled, its dependencies declared by this package instead.
copy('packages/ai/dist', 'node_modules/@harbor/ai/dist');
const ai = readJson(join(app, 'packages/ai/package.json'));
writeFileSync(
  join(out, 'node_modules/@harbor/ai/package.json'),
  JSON.stringify({ name: ai.name, version: ai.version, type: ai.type, main: ai.main, exports: ai.exports }, null, 2)
);

cpSync(modelDir, join(out, 'models'), { recursive: true });
cpSync(join(here, 'launcher.mjs'), join(out, 'launcher.mjs'));
cpSync(join(here, 'README.md'), join(out, 'README.md'));

writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: 'harborloop-server',
      version,
      description: "Harbor's local edition server: installed and started by `harbor local` (the harborloop package).",
      type: 'module',
      license: 'MIT',
      // npm provenance rejects a publish whose repository does not match the
      // repo that built it.
      repository: { type: 'git', url: 'git+https://github.com/gethrbr/harbor.git', directory: 'docker/local/server' },
      engines: { node: '>=22.12' },
      bin: { 'harbor-server': 'launcher.mjs' },
      files: ['launcher.mjs', 'README.md', 'backend', 'mcp-server', 'web', 'models'],
      dependencies,
      bundleDependencies: ['@harbor/ai'],
    },
    null,
    2
  )}\n`
);
console.log(`assembled harborloop-server ${version}: ${Object.keys(dependencies).length} dependencies`);
