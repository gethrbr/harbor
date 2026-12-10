// Harbor's guard refuses a shell command that would change an agent's hook config or Harbor's
// home. A glob with no letters of its own in a folder part (`.*/settings.json`) is expanded by
// the shell (or by `glob.glob` in code) into `.claude/settings.json`, so it is that write
// (security review). A `.*` that is a regex (`grep '.*'`, `sed 's/.*//'`) stays allowed.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  ])('%s is refused', (command) => {
    expect(writes(command)).not.toEqual([]);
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
  ])('%s', (command) => {
    expect(writes(command)).toEqual([]);
  });
});
