// Writes SHA256SUMS.txt beside the release builds: the file `harbor app`
// checks every download against. Usage: node scripts/checksums.mjs <folder>

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const folder = process.argv[2];
if (!folder) {
  process.stderr.write('usage: node scripts/checksums.mjs <folder with the builds>\n');
  process.exit(2);
}

const hashOf = (path) =>
  new Promise((done, fail) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => done(hash.digest('hex')))
      .on('error', fail);
  });

const builds = (await readdir(folder)).filter((name) => /^Harbor-.+\.(zip|AppImage)$/.test(name)).sort();
if (builds.length === 0) {
  process.stderr.write(`no Harbor-*.zip or Harbor-*.AppImage in ${folder}\n`);
  process.exit(1);
}
const lines = [];
for (const name of builds) lines.push(`${await hashOf(join(folder, name))}  ${name}`);
await writeFile(join(folder, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
process.stdout.write(`${lines.join('\n')}\n`);
