import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  deniedCommand,
  maskCommand,
  repoFactsUrl,
  scanRepoFacts,
  sendRepoFacts,
  type RepoFacts,
} from '../repo-facts.js';

let repo: string;
let stateDir: string;

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

function commitAll(): void {
  execFileSync('git', ['add', '-A', '-f'], { cwd: repo });
  execFileSync(
    'git',
    [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '-q', '-m', 'files',
    ],
    { cwd: repo }
  );
}

const PACKAGE = {
  name: '@acme/api',
  version: '1.0.0',
  scripts: {
    'db:sync': 'prisma db push',
    build: 'tsc -p .',
    clean: 'rm -rf dist',
    deploy: 'API_KEY=sk_live_123 vercel --prod',
  },
  dependencies: { '@prisma/client': '^6.0.0' },
};

const SETTINGS = {
  permissions: {
    deny: [
      'Bash(git push --force:*)',
      'Bash(supabase db reset:*)',
      'Bash(rm -rf:*)',
      'Read(./.env)',
    ],
  },
};

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'harbor-repo-facts-'));
  stateDir = await mkdtemp(join(tmpdir(), 'harbor-repo-facts-state-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

describe('scanRepoFacts', () => {
  beforeEach(async () => {
    await put('package.json', JSON.stringify(PACKAGE));
    await put('prisma/schema.prisma', 'datasource db { provider = "postgresql" }\n');
    await put('Dockerfile', 'FROM node:22\n');
    await put('.github/workflows/ci.yml', 'on: push\n');
    await put('.env.example', 'DATABASE_URL=\n');
    await put('.claude/settings.json', JSON.stringify(SETTINGS));
    commitAll();
  });

  it('names the tools the committed files and dependencies show', () => {
    const { tools } = scanRepoFacts(repo);
    expect(tools).toEqual(
      expect.arrayContaining(['prisma', 'docker', 'github', 'github-workflows', 'dotenv', 'npm-package'])
    );
    expect(tools).not.toContain('terraform');
    expect(tools).not.toContain('kubernetes');
  });

  it('keeps only the scripts that reach a built-in, through the hook’s own matcher', () => {
    const { scripts } = scanRepoFacts(repo);
    expect(scripts).toEqual([
      { file: 'package.json', name: 'db:sync', command: 'prisma db push', catalogId: 'prisma-db-push' },
    ]);
  });

  it('turns deny entries into a built-in when one covers them, a matcher when none does', () => {
    const { denies } = scanRepoFacts(repo);
    expect(denies).toEqual([
      { agent: 'claude', entry: 'Bash(git push --force:*)', command: 'git push --force', catalogId: 'git-push-force' },
      {
        agent: 'claude',
        entry: 'Bash(supabase db reset:*)',
        command: 'supabase db reset',
        matcher: { program: 'supabase', argv: ['db', 'reset'] },
      },
      // A prefix has no operands, so the built-in's path predicate cannot refuse it.
      { agent: 'claude', entry: 'Bash(rm -rf:*)', command: 'rm -rf', catalogId: 'rm-recursive' },
    ]);
  });

  // Review: the resolver reports a script call as typed first now, and the
  // suggestion took that `npm run seed`, which no hook before 0.6.10 reports.
  it('matches a denied script by what it runs, not by the call that names it', async () => {
    await put(
      'package.json',
      JSON.stringify({ ...PACKAGE, scripts: { seed: 'node scripts/seed.js --wipe' } })
    );
    await put(
      '.claude/settings.json',
      JSON.stringify({ permissions: { deny: ['Bash(npm run seed:*)'] } })
    );
    commitAll();

    expect(scanRepoFacts(repo).denies).toEqual([
      {
        agent: 'claude',
        entry: 'Bash(npm run seed:*)',
        command: 'npm run seed',
        matcher: { program: 'node', argv: ['scripts/seed.js'], flags: ['--wipe'] },
      },
    ]);
  });

  it('reads what is committed, never an untracked file or an uncommitted edit', async () => {
    await put('infra/package.json', JSON.stringify({ scripts: { up: 'terraform apply' } }));
    await put('main.tf', 'provider "aws" {}\n');
    await put('package.json', JSON.stringify({ ...PACKAGE, scripts: { wipe: 'git reset --hard' } }));

    const facts = scanRepoFacts(repo);
    expect(facts.tools).not.toContain('terraform');
    expect(facts.scripts.map((s) => s.name)).toEqual(['db:sync']);
  });

  it('skips a `//` comment key, whose prose can name a command it never runs', async () => {
    await put(
      'tools/package.json',
      JSON.stringify({
        scripts: {
          '//prepublishOnly': 'A tripwire: `npm publish` from here would ship our source.',
          '//clean': 'rm -rf / is what this is not.',
          nuke: 'git clean -fd',
        },
      })
    );
    commitAll();
    expect(scanRepoFacts(repo).scripts.map((s) => s.name)).toEqual(['db:sync', 'nuke']);
  });

  it('skips a package.json in a vendored tree', async () => {
    await put('vendor/lib/package.json', JSON.stringify({ scripts: { nuke: 'git clean -fd' } }));
    commitAll();
    expect(scanRepoFacts(repo).scripts.map((s) => s.name)).toEqual(['db:sync']);
  });

  it('says nothing about a repo git cannot read', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'harbor-not-a-repo-'));
    try {
      expect(scanRepoFacts(empty)).toEqual({ tools: [], scripts: [], denies: [] });
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe('maskCommand', () => {
  it('masks every assignment, keeping the name', () => {
    expect(maskCommand('API_KEY=sk_live_123 vercel --prod')).toBe('API_KEY=… vercel --prod');
    expect(maskCommand('A="x y" B=\'z\' run && C=1 go')).toBe('A=… B=… run && C=… go');
  });

  it('leaves a flag value alone, since it is not an assignment', () => {
    expect(maskCommand('git push --force-with-lease=origin/main')).toBe(
      'git push --force-with-lease=origin/main'
    );
  });
});

describe('deniedCommand', () => {
  it.each([
    ['Bash(git push --force:*)', 'git push --force'],
    ['Bash(npm publish)', 'npm publish'],
    ['Bash(terraform apply *)', 'terraform apply'],
  ])('reads %p as %p', (entry, command) => {
    expect(deniedCommand(entry)).toBe(command);
  });

  it.each(['Read(./.env)', 'Bash(*)', 'Bash()', 'WebFetch'])('ignores %p', (entry) => {
    expect(deniedCommand(entry)).toBeNull();
  });
});

describe('sendRepoFacts', () => {
  const FACTS: RepoFacts = { tools: ['prisma'], scripts: [], denies: [] };
  const ORIGIN = 'https://github.com/acme/api';

  function fakeFetch(status: number): typeof fetch & { calls: { url: string; init: RequestInit }[] } {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ success: true, data: { stored: true } }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch & { calls: typeof calls };
    impl.calls = calls;
    return impl;
  }

  const send = (fetchImpl: typeof fetch, facts = FACTS) =>
    sendRepoFacts({
      apiBase: 'https://api.example.com/v1',
      workspaceId: 'ws_1',
      bearerToken: 'tok',
      repoPath: repo,
      originUrl: ORIGIN,
      fetchImpl,
      dir: stateDir,
      scan: () => facts,
    });

  it('puts the facts on the repo’s binding, by origin', async () => {
    const fetchImpl = fakeFetch(200);
    expect(await send(fetchImpl)).toEqual({ kind: 'sent', facts: FACTS });
    expect(fetchImpl.calls).toHaveLength(1);
    expect(fetchImpl.calls[0].url).toBe(repoFactsUrl('https://api.example.com/v1', 'ws_1'));
    expect(fetchImpl.calls[0].init.method).toBe('PUT');
    expect(JSON.parse(String(fetchImpl.calls[0].init.body))).toEqual({ originUrl: ORIGIN, facts: FACTS });
  });

  it('sends nothing when the facts have not changed, and again when they do', async () => {
    const fetchImpl = fakeFetch(200);
    await send(fetchImpl);
    expect(await send(fetchImpl)).toEqual({ kind: 'unchanged' });
    expect(fetchImpl.calls).toHaveLength(1);

    await send(fetchImpl, { ...FACTS, tools: ['prisma', 'docker'] });
    expect(fetchImpl.calls).toHaveLength(2);
  });

  it('remembers nothing a 404 refused, so a repo bound later is sent then', async () => {
    const refused = fakeFetch(404);
    expect(await send(refused)).toEqual({ kind: 'unsupported' });
    expect(existsSync(join(stateDir, 'repo-facts-sent.json'))).toBe(false);

    const accepted = fakeFetch(200);
    expect((await send(accepted)).kind).toBe('sent');
    const sent = JSON.parse(await readFile(join(stateDir, 'repo-facts-sent.json'), 'utf8'));
    expect(Object.keys(sent)).toEqual([ORIGIN]);
  });

  it('reports a failure instead of throwing', async () => {
    const broken = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await send(broken)).toMatchObject({ kind: 'error' });
  });
});
