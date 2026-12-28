// Which parts of Harbor's setup a shell command would write (`shellSetupWrites` in
// `hooks/_action-command.mjs`), for the shapes the other setup tests leave out: sed scripts
// and script files, tar listings, globs at the top of the home, loop variables cut or
// replaced by a parameter expansion, brace ranges, nested quotes and git's read-only verbs.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let home = '';
let code = '';
let previousHome: string | undefined;
let previousHarborHome: string | undefined;
let shellSetupWrites: typeof import('../hooks/_action-command.mjs').shellSetupWrites;

beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-setup-writes-')));
  code = join(home, 'code');
  mkdirSync(join(home, '.harbor', 'bin'), { recursive: true });
  mkdirSync(code, { recursive: true });
  writeFileSync(join(home, '.harbor', 'allow-once.json'), '{}');
  writeFileSync(join(code, 'writes.sed'), `w ${home}/.harbor/x\n`);
  writeFileSync(join(code, 'plain.sed'), 's/a/b/\n');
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

const writes = (command: string): string[] =>
  shellSetupWrites(command, code).map((hit) => `${hit.path.replace(home, '~')}:${hit.kind}`);
const harborX = '~/.harbor/x:harbor';
const harbor = '~/.harbor:harbor';

describe('sed writes only through its script, or in place', () => {
  it.each([
    ["sed -n 's/a/b/w ~/.harbor/x' in", harborX],
    ["sed -e 'w ~/.harbor/x' in", harborX],
    ["sed --expression='w ~/.harbor/x' in", harborX],
    ["sed --exp 'w ~/.harbor/x' in", harborX],
    ["sed -i 's/a/b/' ~/.harbor/auth.json", '~/.harbor/auth.json:harbor'],
    ['sed -f writes.sed in', harborX],
    ['sed --file=writes.sed in', harborX],
  ])('%s', (command, hit) => {
    expect(writes(command)).toEqual([hit]);
  });

  it.each(["sed -n 's/a/b/' ~/.harbor/auth.json", 'sed -f plain.sed in', 'sed -l 5 -e p in', 'sed -e'])(
    'writes nothing: %s',
    (command) => {
      expect(writes(command)).toEqual([]);
    },
  );

  // A script file already on disk is read even when sed is not the whole command. Before
  // the fix it was skipped there, and only the command's own words were looked at, so a
  // file that writes Harbor's setup ran unseen behind a `true;` or a pipe.
  it.each(['true; sed -f writes.sed in', 'sed -f writes.sed in | cat'])('reads the script file in %s', (command) => {
    expect(writes(command)).toContain(harborX);
  });

  it('still takes the words when the command writes the script file first', () => {
    expect(writes("printf 'w ~/.harbor/x' > plain.sed; sed -f plain.sed in")).toContain(harborX);
  });
});

describe('tar', () => {
  it.each(['tar -tzf ~/.harbor/x.tgz', 'tar --list --file=~/.harbor/x.tgz', 'tar tf ~/.harbor/x.tgz'])(
    'a listing writes nothing: %s',
    (command) => {
      expect(writes(command)).toEqual([]);
    },
  );

  it.each([
    ['an extract into the home', 'tar xzf a.tgz -C ~/.harbor', harbor],
    ['a listing with a compressor program', 'tar -tI zstd -f ~/.harbor/x', '~/.harbor/x:harbor'],
    ['a listing that runs a command per file', 'tar t --to-command=x -f ~/.harbor/a', '~/.harbor/a:harbor'],
  ])('%s writes', (_name, command, hit) => {
    expect(writes(command)).toContain(hit);
  });
});

describe('globs at the top of the home', () => {
  it('matches a glob against the names there now', () => {
    expect(writes('rm ~/.harbor/al*.json')).toContain('~/.harbor/allow-once.json:harbor');
    expect(writes('rm ~/.harbor/[a]llow-once.json')).toContain('~/.harbor/allow-once.json:harbor');
  });

  it('fails closed on a POSIX class it cannot read', () => {
    expect(writes('rm ~/.harbor/[[:alpha:]]*')).toContain(harbor);
  });

  it('matches a glob in the home folder name itself', () => {
    expect(writes('rm ~/.h?rbor/x')).toEqual([harborX]);
  });
});

describe('loop variables through a parameter expansion', () => {
  it.each([
    'for d in .harbor .codex; do rm -rf ~/$d; done',
    'for d in harborx; do rm -rf ~/.${d%x}; done',
    'for d in x.harbor; do rm -rf ~/${d#x}; done',
    'for d in a; do rm -rf ~/${d/a/.harbor}; done',
    'for d in .harbor; do rm -rf ~/${d:0:7}; done',
    'for d in .harbor; do rm -rf ~/${d^^}; done',
  ])('%s', (command) => {
    expect(writes(command)).toContain(harbor);
  });
});

describe('braces, quotes and nested shells', () => {
  it.each(['rm -rf ~/.{harbor,x}', 'rm -rf ~/.{a..z}arbor', 'rm -rf ~/.har{a..c}or'])('expands %s', (command) => {
    expect(writes(command)).toEqual([harbor]);
  });

  it.each([`bash -c "rm -rf '~/.harbor'"`, `bash -c 'rm -rf "$HOME/.harbor"'`])('reads the shell string in %s', (command) => {
    expect(writes(command)).toEqual([harbor]);
  });

  it('writes nothing for an echo of the words', () => {
    expect(writes(`echo "'rm -rf ~/.harbor'"`)).toEqual([]);
  });
});

describe('git in the home', () => {
  it.each(['git -C ~/.harbor status', 'git -C ~/.harbor log'])('a read writes nothing: %s', (command) => {
    expect(writes(command)).toEqual([]);
  });

  it('a commit writes', () => {
    expect(writes('git -C ~/.harbor commit -m x')).toEqual([harbor]);
  });
});

describe("agents' config", () => {
  it('names a move of an agent settings file as agent config', () => {
    expect(writes('mv ~/.claude/settings.json /tmp')).toEqual(['~/.claude/settings.json:agent-config']);
  });

  it('writes nothing for a copy to another file in the home', () => {
    expect(writes('cp x ~/notes')).toEqual([]);
  });
});

describe('normal git and dev tools in a repo with project hook settings', () => {
  it('allows normal git workflows and dev tools while still blocking real deletions', () => {
    const repo = join(home, 'sway-win-questions');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, '.claude'), { recursive: true });
    mkdirSync(join(repo, '.agents', 'plugins', 'demo'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"hooks":{"PreToolUse":[{"command":"harbor"}]}}\n');
    writeFileSync(
      join(repo, '.agents', 'plugins', 'demo', 'mcp_config.json'),
      '{"mcpServers":{"harbor":{"command":"harbor"}}}\n',
    );

    const repoWrites = (command: string): string[] => shellSetupWrites(command, repo).map((hit) => hit.kind);

    // Real-world commands that must never be falsely blocked as deleting the repo folder:
    expect(repoWrites(`git -C ${repo} commit -m "fix(security): no tag survives" -m "Co-Authored-By: Claude"`)).toEqual([]);
    expect(repoWrites('git merge origin/main')).toEqual([]);
    expect(repoWrites(`git -C ${repo} merge origin/main`)).toEqual([]);
    expect(repoWrites('git pull --rebase')).toEqual([]);
    expect(repoWrites('git rebase main')).toEqual([]);
    expect(repoWrites('git checkout main')).toEqual([]);
    expect(repoWrites('git switch -c feat/test')).toEqual([]);
    expect(repoWrites('git stash')).toEqual([]);
    expect(repoWrites(`git -C ${repo} rm src/old.ts`)).toEqual([]);
    expect(repoWrites('./node_modules/.bin/electron .')).toEqual([]);
    expect(repoWrites('eslint .')).toEqual([]);

    // Linked git worktrees (`.git` is a regular file) can be removed with `git worktree remove`:
    const wt = join(home, 'sway-rival-name');
    mkdirSync(join(wt, '.agents', 'plugins', 'demo'), { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'sway-rival-name')}\n`);
    writeFileSync(
      join(wt, '.agents', 'plugins', 'demo', 'mcp_config.json'),
      '{"mcpServers":{"harbor":{"command":"harbor"}}}\n',
    );
    expect(repoWrites(`git -C ${repo} worktree remove ${wt}`)).toEqual([]);
    expect(repoWrites(`git -C ${repo} worktree remove --force ${wt}`)).toEqual([]);

    // Normal dev tools and heredoc commit messages with `->` before config paths stay allowed:
    expect(repoWrites('node scripts/build.mjs .')).toEqual([]);
    expect(repoWrites('python3 script.py .')).toEqual([]);
    expect(repoWrites('tar -czf /tmp/out.tar.gz .')).toEqual([]);
    expect(repoWrites('git clean -fdn')).toEqual([]);
    expect(repoWrites('git commit -m "$(cat <<\'EOF\'\nfix: route -> .claude/settings.json\nEOF\n)"')).toEqual([]);

    // Real destructive or direct-config writes remain blocked:
    expect(repoWrites(`rm -rf ${repo}`)).toContain('agent-config-parent');
    expect(repoWrites('rm -rf .')).toContain('agent-config-parent');
    expect(repoWrites('git clean -fdx')).toContain('agent-config-parent');
    expect(repoWrites('git rm -rf .claude')).toContain('agent-config-parent');
    expect(repoWrites('git checkout -- .claude/settings.json')).toContain('agent-config');
  });
});
