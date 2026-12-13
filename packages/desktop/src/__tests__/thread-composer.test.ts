// The box's `@` files and `/` commands. Scratch repos and a scratch HOME only:
// the real ~/.claude is never read.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import { commandDescription, readAgentCommands, readThreadFiles, splitFileList } from '../thread-composer.js';

const made: string[] = [];

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-composer-')));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), body);
  }
}

const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1' });

describe('files for @', () => {
  it('lists tracked and untracked files, never ignored ones', async () => {
    const dir = scratch();
    execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnv() });
    write(dir, { 'src/cart.ts': 'x', 'README.md': 'x', '.gitignore': 'dist/\n', 'dist/out.js': 'x', 'new.ts': 'x' });
    execFileSync('git', ['add', 'src/cart.ts', 'README.md', '.gitignore'], { cwd: dir, env: gitEnv() });
    const reply = await readThreadFiles({ cwd: dir }, gitEnv());
    expect(reply).toMatchObject({ ok: true, state: 'repo', capped: false });
    if (!reply.ok || reply.state !== 'repo') throw new Error('not a repo');
    expect([...reply.files].sort()).toEqual(['.gitignore', 'README.md', 'new.ts', 'src/cart.ts']);
  });

  it('says when the folder is not a repo, and refuses a folder that is not there', async () => {
    expect(await readThreadFiles({ cwd: scratch() }, gitEnv())).toEqual({ ok: true, state: 'not-a-repo' });
    expect(await readThreadFiles({ cwd: 'relative/path' }, gitEnv())).toMatchObject({ ok: false });
    expect(await readThreadFiles({ cwd: join(scratch(), 'gone') }, gitEnv())).toMatchObject({ ok: false });
    expect(await readThreadFiles(null, gitEnv())).toMatchObject({ ok: false });
  });

  it('caps the list', () => {
    expect(splitFileList('a\0b\0c\0', 2)).toEqual({ files: ['a', 'b'], capped: true });
    expect(splitFileList('a\0b\0', 5)).toEqual({ files: ['a', 'b'], capped: false });
    expect(splitFileList('')).toEqual({ files: [], capped: false });
  });
});

describe('commands for /', () => {
  it("reads the project's and the person's commands, the project's first and winning a clash", async () => {
    const home = scratch();
    const project = scratch();
    write(project, {
      '.claude/commands/review.md': '---\ndescription: "Review the diff"\n---\nReview $ARGUMENTS',
      '.claude/commands/frontend/component.md': '# Make a component\nbody',
      '.claude/commands/notes.txt': 'not a command',
      '.claude/commands/bad name.md': 'skipped',
    });
    write(home, {
      '.claude/commands/review.md': 'the user one',
      '.claude/commands/ship.md': '\n\nShip it to staging\n',
    });
    const reply = await readAgentCommands({ cwd: project, vendor: 'claude' }, { HOME: home });
    expect(reply).toEqual({
      ok: true,
      commands: [
        { name: 'frontend:component', scope: 'project', description: 'Make a component' },
        { name: 'review', scope: 'project', description: 'Review the diff' },
        { name: 'ship', scope: 'user', description: 'Ship it to staging' },
      ],
    });
  });

  it('lists none for an agent that does not read these folders', async () => {
    const home = scratch();
    write(home, { '.claude/commands/ship.md': 'x' });
    expect(await readAgentCommands({ cwd: scratch(), vendor: 'codex' }, { HOME: home })).toEqual({ ok: true, commands: [] });
  });

  it('is fine with no command folders at all', async () => {
    expect(await readAgentCommands({ cwd: scratch(), vendor: 'claude' }, { HOME: scratch() })).toEqual({ ok: true, commands: [] });
  });

  it('reads a description from the frontmatter or the first line', () => {
    expect(commandDescription('---\ndescription: Fix lint\nallowed-tools: Bash\n---\nbody')).toBe('Fix lint');
    expect(commandDescription('---\nallowed-tools: Bash\n---\n\n## Do the thing\n')).toBe('Do the thing');
    expect(commandDescription('')).toBe('');
  });
});

describe('the bridge', () => {
  it('has a channel for each, answered by main', () => {
    expect(CHANNELS.threadFiles).toBe('harbor:thread-files');
    expect(CHANNELS.agentCommands).toBe('harbor:agent-commands');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['threadFiles', 'agentCommands']));
  });
});
