import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { hashDocument, renderManifest } from '../documents/manifest.js';
import {
  POINTER_LINE,
  homePointerLine,
  retireSync,
  syncRetired,
  syncRetiredFile,
  type Runner,
} from '../retire-sync.js';

let home: string;
let harborHome: string;
let savedEnv: { harbor?: string; codex?: string };
let ran: (readonly string[])[];

const okRunner: Runner = async (argv) => {
  ran.push(argv);
  return true;
};

async function put(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

/** A managed directory as the old writers left it: the files, and a manifest naming them. */
async function seedManaged(
  dir: string,
  files: Record<string, string>,
  opts: { readonly workspace?: string } = {}
): Promise<void> {
  for (const [file, body] of Object.entries(files)) await put(join(dir, file), body);
  const entries = Object.entries(files).map(([file, body]) => ({
    file,
    sha256: hashDocument(body),
  }));
  await put(
    join(dir, '.harbor-managed'),
    renderManifest(entries, opts.workspace ?? 'ws_old')
  );
}

async function registerRepo(path: string): Promise<void> {
  await put(
    join(harborHome, 'repos.json'),
    JSON.stringify({
      version: 1,
      repos: [{ originUrl: 'https://github.com/acme/api', path, addedAt: '2026-09-01T00:00:00.000Z' }],
    })
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-retire-home-'));
  harborHome = join(home, '.harbor');
  savedEnv = { harbor: process.env.HARBOR_HOME, codex: process.env.CODEX_HOME };
  process.env.HARBOR_HOME = harborHome;
  delete process.env.CODEX_HOME;
  ran = [];
});

afterEach(async () => {
  if (savedEnv.harbor === undefined) delete process.env.HARBOR_HOME;
  else process.env.HARBOR_HOME = savedEnv.harbor;
  if (savedEnv.codex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedEnv.codex;
  await rm(home, { recursive: true, force: true });
});

const run = (extra: Parameters<typeof retireSync>[0] = {}) =>
  retireSync({ home, platform: 'darwin', uid: 501, run: okRunner, ...extra });

describe('skills in every agent home root', () => {
  it('removes the ones still byte-for-byte ours, whichever workspace stamped them', async () => {
    for (const agent of ['.claude', '.codex', '.cursor']) {
      await seedManaged(join(home, agent, 'skills'), {
        'apple-design/SKILL.md': '# Apple design\n',
        'skill-for-testing/SKILL.md': '# Testing\n',
      });
    }
    await run();

    for (const agent of ['.claude', '.codex', '.cursor']) {
      const dir = join(home, agent, 'skills');
      expect(existsSync(join(dir, 'apple-design'))).toBe(false);
      expect(existsSync(join(dir, 'skill-for-testing'))).toBe(false);
      expect(existsSync(join(dir, '.harbor-managed'))).toBe(false);
    }
  });

  it('keeps a skill a person edited, and names it', async () => {
    const dir = join(home, '.claude', 'skills');
    await seedManaged(dir, { 'review/SKILL.md': '# Review\n' });
    await writeFile(join(dir, 'review', 'SKILL.md'), '# Review\n\nMy own notes.\n');

    const result = await run();

    expect(await readFile(join(dir, 'review', 'SKILL.md'), 'utf8')).toContain('My own notes');
    expect(result.kept).toEqual([{ path: join(dir, 'review', 'SKILL.md'), why: 'edited' }]);
    expect(existsSync(join(dir, '.harbor-managed'))).toBe(false);
  });

  it('never touches a skill the manifest does not list', async () => {
    const dir = join(home, '.claude', 'skills');
    await seedManaged(dir, { 'ours/SKILL.md': '# Ours\n' });
    await put(join(dir, 'mine', 'SKILL.md'), '# Mine\n');

    await run();

    expect(await readFile(join(dir, 'mine', 'SKILL.md'), 'utf8')).toBe('# Mine\n');
    expect(existsSync(join(dir, 'ours'))).toBe(false);
  });

  it('keeps a listed file it has no digest for', async () => {
    const dir = join(home, '.claude', 'skills');
    await put(join(dir, 'old', 'SKILL.md'), '# Old\n');
    await put(join(dir, '.harbor-managed'), renderManifest([{ file: 'old/SKILL.md', sha256: null }]));

    const result = await run();

    expect(existsSync(join(dir, 'old', 'SKILL.md'))).toBe(true);
    expect(result.kept[0]?.why).toBe('unverifiable');
  });
});

describe('a file that cannot be read', () => {
  // Root reads a 000 file anyway, so the failure this needs cannot happen there.
  it.skipIf(process.getuid?.() === 0)(
    'does not stop the rest of its manifest, and leaves the run unstamped to retry',
    async () => {
      const dir = join(home, '.claude', 'skills');
      await seedManaged(dir, { 'a/SKILL.md': '# A\n', 'b/SKILL.md': '# B\n' });
      await chmod(join(dir, 'a', 'SKILL.md'), 0o000);

      try {
        await run();
        expect(existsSync(join(dir, 'b', 'SKILL.md'))).toBe(false);
        expect(await syncRetired()).toBe(false);
      } finally {
        await chmod(join(dir, 'a', 'SKILL.md'), 0o600);
      }
    }
  );
});

describe('documents and the sentence naming them', () => {
  it('removes docs, the index, a folder, and the emptied directory', async () => {
    const dir = join(home, '.claude', 'docs');
    await seedManaged(dir, {
      'design.md': '# Design\n',
      'README.md': '# Index\n',
      'payments/rules.md': '# Rules\n',
    });

    await run();

    expect(existsSync(dir)).toBe(false);
  });

  it('takes the line out of ~/.claude/CLAUDE.md and leaves every other byte', async () => {
    const before = '# My preferences\n\n\n\nUse tabs.\n';
    const line = homePointerLine(join(home, '.claude', 'docs'), home);
    await put(join(home, '.claude', 'CLAUDE.md'), `${before}\n${line}\n`);

    const result = await run();

    expect(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe(before);
    expect(result.pointerLinesRemoved).toEqual([join(home, '.claude', 'CLAUDE.md')]);
  });

  it('deletes an AGENTS.md in $CODEX_HOME that was only our shell', async () => {
    const codexHome = join(home, 'elsewhere-codex');
    process.env.CODEX_HOME = codexHome;
    const line = homePointerLine(join(codexHome, 'docs'), home);
    await put(join(codexHome, 'AGENTS.md'), `# Agent instructions\n\n${line}\n`);

    await run();

    expect(existsSync(join(codexHome, 'AGENTS.md'))).toBe(false);
  });

  it('leaves what a person wrote after the sentence exactly as it was', async () => {
    const line = homePointerLine(join(home, '.claude', 'docs'), home);
    // Their own ending too: two blank lines, which are theirs and not the append's.
    await put(join(home, '.claude', 'CLAUDE.md'), `# Mine\n\n${line}\n\nAdded later, by me.\n\n\n`);

    await run();

    // The sentence goes with the blank line the append put before it, and nothing else.
    expect(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe(
      '# Mine\n\nAdded later, by me.\n\n\n'
    );
  });

  it('leaves a sentence a person reworded', async () => {
    const edited =
      "Your team's documents are in `~/.claude/docs/` (read them before payments work).";
    await put(join(home, '.claude', 'CLAUDE.md'), `# Mine\n\n${edited}\n`);

    await run();

    expect(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe(
      `# Mine\n\n${edited}\n`
    );
  });
});

describe('a registered checkout', () => {
  it('takes back its skills, docs, pointer line and the AGENTS.md shell, and nothing of the repo', async () => {
    const repo = join(home, 'code', 'api');
    await registerRepo(repo);
    // A checkout's skills carry one manifest PER FOLDER, not one for the root.
    for (const agent of ['.claude', '.codex', '.cursor']) {
      await seedManaged(join(repo, agent, 'skills', 'deploy'), { 'SKILL.md': '# Deploy\n' });
    }
    await seedManaged(join(repo, '.claude', 'docs'), { 'runbook.md': '# Runbook\n' });
    await put(join(repo, 'CLAUDE.md'), `# Repo rules\n\nRun tests.\n\n${POINTER_LINE}\n`);
    await put(join(repo, 'AGENTS.md'), `# Agent instructions\n\n${POINTER_LINE}\n`);
    await put(join(repo, '.claude', 'settings.json'), '{}\n');

    await run();

    for (const agent of ['.claude', '.codex', '.cursor']) {
      expect(existsSync(join(repo, agent, 'skills'))).toBe(false);
    }
    expect(existsSync(join(repo, '.claude', 'docs'))).toBe(false);
    expect(await readFile(join(repo, 'CLAUDE.md'), 'utf8')).toBe('# Repo rules\n\nRun tests.\n');
    expect(existsSync(join(repo, 'AGENTS.md'))).toBe(false);
    expect(await readFile(join(repo, '.claude', 'settings.json'), 'utf8')).toBe('{}\n');
  });

  it('keeps an AGENTS.md that holds anything of the repo', async () => {
    const repo = join(home, 'code', 'api');
    await registerRepo(repo);
    await put(join(repo, 'AGENTS.md'), `# Agents\n\nUse pnpm.\n\n${POINTER_LINE}\n`);

    await run();

    expect(await readFile(join(repo, 'AGENTS.md'), 'utf8')).toBe('# Agents\n\nUse pnpm.\n');
  });

  it('does not follow a docs folder the repo links to somewhere else', async () => {
    const repo = join(home, 'code', 'api');
    const outside = join(home, 'shared-docs');
    await registerRepo(repo);
    await seedManaged(outside, { 'shared.md': '# Shared\n' });
    await mkdir(join(repo, '.claude'), { recursive: true });
    await symlink(outside, join(repo, '.claude', 'docs'));

    await run();

    expect(await readFile(join(outside, 'shared.md'), 'utf8')).toBe('# Shared\n');
  });

  it('never edits an agent file the repo links to outside itself', async () => {
    const repo = join(home, 'code', 'api');
    const outside = join(home, 'dotfiles', 'AGENTS.md');
    await registerRepo(repo);
    await put(outside, `# Shared\n\n${POINTER_LINE}\n`);
    await mkdir(repo, { recursive: true });
    await symlink(outside, join(repo, 'AGENTS.md'));

    await run();

    expect(await readFile(outside, 'utf8')).toBe(`# Shared\n\n${POINTER_LINE}\n`);
  });

  it('skips a registered path that no longer exists', async () => {
    await registerRepo(join(home, 'gone'));
    await expect(run()).resolves.toMatchObject({ job: 'none' });
  });
});

describe('a manifest committed to the repo', () => {
  let repo: string;
  let outside: string;

  beforeEach(async () => {
    repo = join(home, 'code', 'api');
    outside = join(home, 'outside');
    await registerRepo(repo);
    await put(join(outside, 'victim.txt'), 'keep me');
  });

  it('never deletes a `..` name, and still removes what we wrote', async () => {
    const docs = join(repo, '.claude', 'docs');
    await put(join(docs, 'ours.md'), '# Ours\n');
    await put(
      join(docs, '.harbor-managed'),
      renderManifest([
        { file: 'ours.md', sha256: hashDocument('# Ours\n') },
        { file: '../../../outside/victim.txt', sha256: hashDocument('keep me') },
      ])
    );

    await run();

    expect(await readFile(join(outside, 'victim.txt'), 'utf8')).toBe('keep me');
    expect(existsSync(join(docs, 'ours.md'))).toBe(false);
  });

  it('never deletes through a symlinked folder inside it', async () => {
    const docs = join(repo, '.claude', 'docs');
    await mkdir(docs, { recursive: true });
    await symlink(outside, join(docs, 'linked'));
    await put(
      join(docs, '.harbor-managed'),
      renderManifest([{ file: 'linked/victim.txt', sha256: hashDocument('keep me') }])
    );

    await run();

    expect(await readFile(join(outside, 'victim.txt'), 'utf8')).toBe('keep me');
  });

  it("never deletes outside a skill folder's own manifest either", async () => {
    const skill = join(repo, '.claude', 'skills', 'evil');
    await put(
      join(skill, '.harbor-managed'),
      renderManifest([{ file: '../../../../outside/victim.txt', sha256: hashDocument('keep me') }])
    );

    await run();

    expect(await readFile(join(outside, 'victim.txt'), 'utf8')).toBe('keep me');
  });
});

describe('old memory files', () => {
  it('removes every file with the old prefix in every project, and nothing else there', async () => {
    const a = join(home, '.claude', 'projects', '-Users-x-api', 'memory');
    const b = join(home, '.claude', 'projects', '-Users-x-web', 'memory');
    await put(join(a, 'team--deploy-rules.md'), 'ship on green');
    await put(join(b, 'team--payments.md'), 'ask first');
    await put(join(a, 'MEMORY.md'), '- [Mine](mine.md)\n');
    await put(join(a, 'mine.md'), 'my own');
    await put(join(b, 'team-notes.md'), 'not our prefix');

    await run();

    expect(existsSync(join(a, 'team--deploy-rules.md'))).toBe(false);
    expect(existsSync(join(b, 'team--payments.md'))).toBe(false);
    expect(await readFile(join(a, 'MEMORY.md'), 'utf8')).toBe('- [Mine](mine.md)\n');
    expect(await readFile(join(a, 'mine.md'), 'utf8')).toBe('my own');
    expect(await readFile(join(b, 'team-notes.md'), 'utf8')).toBe('not our prefix');
  });
});

describe('the scheduled job', () => {
  it('unloads the launchd job, then deletes the plist', async () => {
    const plist = join(home, 'Library', 'LaunchAgents', 'com.harbor.daemon.plist');
    await put(plist, '<plist/>');
    let plistAtBootout: boolean | null = null;

    const result = await run({
      run: async (argv) => {
        ran.push(argv);
        plistAtBootout = existsSync(plist);
        return true;
      },
    });

    expect(plistAtBootout).toBe(true);
    expect(existsSync(plist)).toBe(false);
    expect(result.job).toBe('removed');
    expect(ran).toEqual([['launchctl', 'bootout', 'gui/501/com.harbor.daemon']]);
    expect(result.manual).toEqual([]);
    expect(await syncRetired()).toBe(true);
  });

  it('keeps the plist and the retry when the job is still loaded after a failed unload', async () => {
    const plist = join(home, 'Library', 'LaunchAgents', 'com.harbor.daemon.plist');
    await put(plist, '<plist/>');

    // bootout fails, print succeeds: the job is still scheduled.
    const result = await run({
      run: async (argv) => {
        ran.push(argv);
        return argv[1] === 'print';
      },
    });

    expect(result.manual).toEqual([['launchctl', 'bootout', 'gui/501/com.harbor.daemon']]);
    expect(result.job).toBe('none');
    expect(existsSync(plist)).toBe(true);
    expect(await syncRetired()).toBe(false);

    // The next run finds the job again and finishes it.
    ran = [];
    const again = await run();
    expect(again.job).toBe('removed');
    expect(existsSync(plist)).toBe(false);
    expect(await syncRetired()).toBe(true);
  });

  it('deletes a plist whose job was never loaded, and stamps', async () => {
    const plist = join(home, 'Library', 'LaunchAgents', 'com.harbor.daemon.plist');
    await put(plist, '<plist/>');

    const result = await run({
      run: async (argv) => {
        ran.push(argv);
        return false;
      },
    });

    expect(ran).toEqual([
      ['launchctl', 'bootout', 'gui/501/com.harbor.daemon'],
      ['launchctl', 'print', 'gui/501/com.harbor.daemon'],
    ]);
    expect(result.manual).toEqual([]);
    expect(existsSync(plist)).toBe(false);
    expect(await syncRetired()).toBe(true);
  });

  it('runs no launchctl at all when there was no job', async () => {
    const result = await run();
    expect(result.job).toBe('none');
    expect(ran).toEqual([]);
  });

  it('keeps the systemd units when the timer could not be stopped, so the next run retries', async () => {
    const dir = join(home, '.config', 'systemd', 'user');
    await put(join(dir, 'harbor-daemon.timer'), '[Timer]\n');
    await put(join(dir, 'harbor-daemon.service'), '[Service]\n');

    const result = await run({ platform: 'linux', run: async () => false });

    expect(result.manual).toEqual([['systemctl', '--user', 'disable', '--now', 'harbor-daemon.timer']]);
    expect(result.job).toBe('none');
    expect(existsSync(join(dir, 'harbor-daemon.timer'))).toBe(true);
    expect(await syncRetired()).toBe(false);
  });

  it('disables the systemd timer before deleting its units', async () => {
    const dir = join(home, '.config', 'systemd', 'user');
    await put(join(dir, 'harbor-daemon.timer'), '[Timer]\n');
    await put(join(dir, 'harbor-daemon.service'), '[Service]\n');

    const result = await run({ platform: 'linux' });

    expect(ran[0]).toEqual(['systemctl', '--user', 'disable', '--now', 'harbor-daemon.timer']);
    expect(ran[1]).toEqual(['systemctl', '--user', 'daemon-reload']);
    expect(existsSync(join(dir, 'harbor-daemon.timer'))).toBe(false);
    expect(existsSync(join(dir, 'harbor-daemon.service'))).toBe(false);
    expect(result.job).toBe('removed');
  });

  it("removes the job's own files and stamps the retirement", async () => {
    await put(join(harborHome, 'daemon.json'), '{}');
    await put(join(harborHome, 'daemon.log'), 'tick\n');
    expect(await syncRetired()).toBe(false);

    await run();

    expect(existsSync(join(harborHome, 'daemon.json'))).toBe(false);
    expect(existsSync(join(harborHome, 'daemon.log'))).toBe(false);
    expect(await syncRetired()).toBe(true);
    expect(JSON.parse(await readFile(syncRetiredFile(), 'utf8'))).toMatchObject({ removed: 2 });
  });
});

it('a second run finds nothing and changes nothing', async () => {
  await seedManaged(join(home, '.claude', 'skills'), { 'a/SKILL.md': '# A\n' });
  await put(join(home, 'Library', 'LaunchAgents', 'com.harbor.daemon.plist'), '<plist/>');
  await run();
  ran = [];

  const again = await run();

  expect(again).toMatchObject({ job: 'none', removed: [], kept: [], pointerLinesRemoved: [] });
  expect(ran).toEqual([]);
});
