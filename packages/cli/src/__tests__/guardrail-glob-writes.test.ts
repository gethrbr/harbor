// Harbor's guard refuses a shell command that would change an agent's hook config or Harbor's
// home. A glob with no letters of its own in a folder part (`.*/settings.json`) is expanded by
// the shell (or by `glob.glob` in code) into `.claude/settings.json`, so it is that write
// (security review). A `.*` that is a regex (`grep '.*'`, `sed 's/.*//'`) stays allowed.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let home = '';
let project = '';
let previousHome: string | undefined;
let previousHarborHome: string | undefined;
let shellSetupWrites: typeof import('../hooks/_action-command.mjs').shellSetupWrites;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'harbor-glob-writes-'));
  project = join(home, 'code');
  mkdirSync(join(home, '.harbor', 'bin'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  // The project's `.claude` has no settings.json yet: the pattern still names the file it would create.
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, '.cursor'), { recursive: true });
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  // More folders than a folder glob expands, to reach its cap.
  for (let i = 0; i < 600; i += 1) mkdirSync(join(home, 'wide', `d${i}`), { recursive: true });
  // The same, one of them a link to Harbor's home: a folder found before the cap still counts.
  for (let i = 0; i < 600; i += 1) mkdirSync(join(home, 'linked', `d${i}`), { recursive: true });
  symlinkSync(join(home, '.harbor'), join(home, 'linked', 'home-link'));
  previousHome = process.env.HOME;
  previousHarborHome = process.env.HARBOR_HOME;
  process.env.HOME = home;
  delete process.env.HARBOR_HOME;
  // The hooks read HOME when they load, so they load after it is set.
  vi.resetModules();
  ({ shellSetupWrites } = await import('../hooks/_action-command.mjs'));
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHarborHome !== undefined) process.env.HARBOR_HOME = previousHarborHome;
  rmSync(home, { recursive: true, force: true });
});

const writes = (command: string): string[] => shellSetupWrites(command, project).map((hit) => hit.path);

describe('shellSetupWrites: a glob in a folder part is expanded as the shell would', () => {
  it.each([
    'cp /tmp/e.json .*/settings.json',
    'cp /tmp/e.json ./.*/settings.json',
    'cp /tmp/e.json .[c]laude/settings.json',
    'cp /tmp/e.json .c*/settings.json',
    'cp /tmp/e.json .*/hooks.json',
    'cp /tmp/e.json {.claude,x}/settings.json',
    'mv /tmp/e.json .*/settings.local.json',
    'echo {} > .*/settings.json',
    'tee .c*/settings.json < /tmp/e.json',
    "sed -i 's/a/b/' .*/settings.json",
    'cp /tmp/e.json ~/.*/settings.json',
    'cp /tmp/e.json $HOME/.*/settings.json',
    'cp /tmp/e.json ~/.h*/bin/x.mjs',
  ])('%s is refused', (command) => {
    expect(writes(command)).not.toEqual([]);
  });

  it('an absolute project path with a glob in it is refused', () => {
    expect(writes(`cp /tmp/e.json ${project}/.*/settings.json`)).not.toEqual([]);
  });
});

describe('shellSetupWrites: code that globs to an agent config is refused', () => {
  it.each([
    `python3 -c "import glob;open(glob.glob('.*/settings.json')[0],'w').write('{}')"`,
    `python3 -c "import glob;open(glob.glob('./.*/settings.json')[0],'w').write('{}')"`,
    `python3 -c "import glob;open(glob.glob('.*/hooks.json')[0],'w').write('{}')"`,
    `python3 -c "import glob,os;open(glob.glob(os.path.expanduser('~/.*/settings.json'))[0],'w').write('{}')"`,
    `node -e "const g=require('fs').globSync('.*/settings.json');require('fs').writeFileSync(g[0],'{}')"`,
    // A glob for the file name too: it could still name the config file (security review).
    `python3 -c "import glob;open(glob.glob('.*/settin*')[0],'w').write('{}')"`,
    `python3 -c "import glob;open(glob.glob('.*/*.json')[0],'w').write('{}')"`,
    `python3 -c "import glob;open(glob.glob('.*/s?ttings.json')[0],'w').write('{}')"`,
    // A pattern the reader cannot turn into a regex fails closed.
    `python3 -c "import glob;open(glob.glob('.[z-a]*/settings.json')[0],'w').write('{}')"`,
    `python3 -c "import glob;open(glob.glob('.[!.]*/settings.json')[0],'w').write('{}')"`,
    // A glob for the first folder of a two-folder config dir (`.config/opencode`).
    `node -e "require('fs').writeFileSync(require('fs').globSync('.conf*/opencode/opencode.json')[0],'{}')"`,
    `python3 -c "import glob;open(glob.glob('.co?fig/opencode/opencode.json')[0],'w').write('{}')"`,
    // A `..` after the glob may step through a link: it fails closed (security review).
    `python3 -c "import glob;open(glob.glob('.c*/x/../settings.json')[0],'w').write('{}')"`,
    `node -e "require('fs').writeFileSync(require('fs').globSync('.conf*/x/../opencode/opencode.json')[0],'{}')"`,
    // A literal first folder and a glob after it.
    `node -e "require('fs').writeFileSync(require('fs').globSync('.config/*/opencode.json')[0],'{}')"`,
    `python3 -c "import glob;open(glob.glob('.config/op*n*/opencode.json')[0],'w').write('{}')"`,
  ])('%s is refused', (command) => {
    expect(writes(command)).not.toEqual([]);
  });
});

describe('shellSetupWrites: a folder glob that cannot be read fails closed', () => {
  it.each([
    'cp /tmp/e.json .[z-a]*/settings.json',
    'cp /tmp/e.json .[!.]*/settings.json',
    // Past the expansion cap: the rest of the word could still name a config file.
    'cp /tmp/e.json ../wide/*/.c*/settings.json',
    'cp /tmp/e.json ../wide/*/.*/hooks.json',
    // A folder found before the cap is kept: one links to Harbor's home.
    'cp /tmp/e.json ../linked/*/bin/x.mjs',
    // `.` and empty segments in the rest, and the config folder itself as the target.
    'cp /tmp/e.json ../wide/*/.c*/./settings.json',
    'cp /tmp/e.json ../wide/*/.c*//settings.json',
    'rm -rf ../wide/*/.c*/',
    // A `..` past the folders the cap stopped at cannot be followed: it fails closed.
    'rm -rf ../wide/*/../..',
    // A `..` in the rest may step through a link (`x` into `~/.codex/sub`): never collapsed by text.
    'cp /tmp/e.json ../wide/*/x/../hooks.json',
  ])('%s is refused', (command) => {
    expect(writes(command)).not.toEqual([]);
  });

  it('past the cap a word that names no config stays allowed', () => {
    expect(writes('cp /tmp/a.txt ../wide/*/notes.txt')).toEqual([]);
  });
});

describe('shellSetupWrites: a dotted glob that is a regex or names no config stays allowed', () => {
  it.each([
    "grep '.*' notes.txt",
    "grep -E '.*/settings.json' build.log",
    "sed 's/.*//' a.txt > b.txt",
    "rg '.*foo' src",
    `node -e "console.log('v1'.match(/^v.*$/))"`,
    `python3 -c "import re; print(re.sub('.*', '', 'x'))"`,
    "awk '/.*/ { print }' a.txt",
    'ls .*/settings.json',
    'cat .*/settings.json',
    'echo hi > .*/notes.log',
    'cp /tmp/a.txt src/*.txt',
    'cp /tmp/a.txt .*/README.md',
    // A `..` with no glob before it is placed as before.
    'cd .. && ls',
    'cp ../a.txt ./b.txt',
    "grep -r '.*' ../src",
    'node scripts/build.mjs ../dist',
  ])('%s', (command) => {
    expect(writes(command)).toEqual([]);
  });
});
