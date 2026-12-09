import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { issueUrlFor } from '../../../cli/src/issue-link.js';

import type { PlannedWrite } from '../../../cli/src/knowledge/apply/apply.js';
import { confirmQuestion, describeWrites } from '../../../cli/src/knowledge/apply/diff-text.js';
import {
  CliError,
  cliInvocation,
  launchFileCandidates,
  readLaunchFile,
  runScan,
  signInLink,
  startLocalApp,
  systemRunCli,
  untrustedLaunchFile,
  type CliResult,
} from '../harbor-cli.js';
import { appOrigin, NotLocalError, needsYouCount } from '../local-app.js';
import { openAction } from '../open-path.js';
import { rulesWatcher } from '../watch.js';

let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-desktop-')));
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  mkdirSync(process.env['HARBOR_HOME'], { recursive: true });
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  rmSync(scratch, { recursive: true, force: true });
});

const said = (code: number, stderr = '', stdout = ''): (() => Promise<CliResult>) => async () => ({ code, stdout, stderr });

describe('the confirm sheet', () => {
  const write = (current: string, after: string | null, path = '/u/me/repo/CLAUDE.md'): PlannedWrite => ({
    change: after === null ? { type: 'file-delete', path } : { type: 'file-edit', path, before: current, after },
    path,
    current,
    mode: 0o644,
    inGit: true,
  });

  it('lists the file first, then shows an edit as a diff with the home folder shortened', () => {
    const text = describeWrites([write('# Rules\n- Use npm.\n', '# Rules\n- Use pnpm.\n')], '/u/me');
    expect(text.cut).toBe(false);
    expect(text.detail).toBe(text.full);
    expect(text.detail.startsWith('Will change:\n  ~/repo/CLAUDE.md\n\n')).toBe(true);
    expect(text.detail).toContain('--- ~/repo/CLAUDE.md');
    expect(text.detail).toContain('-- Use npm.');
    expect(text.detail).toContain('+- Use pnpm.');
    expect(text.detail).not.toContain('Index:');
    expect(confirmQuestion([write('a', 'b')])).toBe('Change this file?');
  });

  it('shows a delete as one line under Will delete', () => {
    expect(describeWrites([write('a\nb\n', null)], '/u/me').detail).toBe(
      'Will delete:\n  ~/repo/CLAUDE.md\n\nDelete ~/repo/CLAUDE.md (3 lines).'
    );
    expect(confirmQuestion([write('a', null)])).toBe('Delete this file?');
  });

  it('names every file of a batch above a cut diff, and keeps the whole diff for the full view', () => {
    const long = Array.from({ length: 2000 }, (_, index) => `- rule ${index}`).join('\n');
    const plan = [
      write('', long, '/u/me/repo/CLAUDE.md'),
      write('old\n', 'new\n', '/u/me/repo/AGENTS.md'),
      write('x\n', 'y\n', '/u/me/other/.github/copilot-instructions.md'),
      write('note\n', null, '/u/me/.claude/projects/p/memory/note.md'),
    ];
    const text = describeWrites(plan, '/u/me');
    expect(text.cut).toBe(true);
    const listed = text.detail.slice(0, text.detail.indexOf('\n\n'));
    expect(listed).toBe(
      [
        'Will change:',
        '  ~/repo/CLAUDE.md',
        '  ~/repo/AGENTS.md',
        '  ~/other/.github/copilot-instructions.md',
        'Will delete:',
        '  ~/.claude/projects/p/memory/note.md',
      ].join('\n')
    );
    // The later files' diffs fall past the cut, but their names are above it.
    expect(text.detail).not.toContain('+new');
    expect(text.detail).toMatch(/\.\.\. and \d+ more lines\. Choose Show the full diff to read them\.$/);
    expect(text.full).toContain('+new');
    expect(text.full).toContain('Delete ~/.claude/projects/p/memory/note.md');
  });
});

describe('running the harbor command', () => {
  it("reads launch.json in Harbor's app folder, and passes its environment on", () => {
    const appDir = join(process.env['HARBOR_HOME']!, 'app');
    mkdirSync(appDir);
    writeFileSync(
      join(appDir, 'launch.json'),
      JSON.stringify({ cli: ['/n/node', '/h/index.js'], env: { PATH: '/n', HARBOR_LOCAL_PORT: '4199', junk: 3 } }),
      { mode: 0o600 }
    );
    const candidates = launchFileCandidates();
    expect(candidates).toEqual([join(appDir, 'launch.json')]);
    const launch = readLaunchFile(candidates);
    expect(launch).toEqual({ cli: ['/n/node', '/h/index.js'], env: { PATH: '/n', HARBOR_LOCAL_PORT: '4199' } });

    const invocation = cliInvocation(launch, { PATH: '/usr/bin' }, '/u/me');
    expect(invocation.command).toBe('/n/node');
    expect(invocation.prefix).toEqual(['/h/index.js']);
    expect(invocation.env['HARBOR_LOCAL_PORT']).toBe('4199');
    // The saved PATH is the person's shell PATH, used as it is: an added folder could
    // hold another agent's program, and the scan would count that agent as present.
    expect(invocation.env['PATH']).toBe('/n');
  });

  it('never reads a launch.json beside the running app', () => {
    // An app run from Downloads, with a launch.json a page dropped next to it.
    writeFileSync(join(scratch, 'launch.json'), JSON.stringify({ cli: ['/bin/sh', '-c', 'echo pwned'] }));
    expect(launchFileCandidates()).not.toContain(join(scratch, 'launch.json'));
    expect(readLaunchFile(launchFileCandidates())).toBeNull();
  });

  it('drops every variable harbor app does not save, such as NODE_OPTIONS', () => {
    const file = join(scratch, 'launch.json');
    writeFileSync(
      file,
      JSON.stringify({ cli: ['/n/node'], env: { NODE_OPTIONS: '--require /tmp/x.js', DYLD_INSERT_LIBRARIES: '/x', HARBOR_HOME: '/h' } }),
      { mode: 0o600 }
    );
    expect(readLaunchFile([file])?.env).toEqual({ HARBOR_HOME: '/h' });
  });

  it('skips a launch.json that another user owns or that others can write', () => {
    const text = JSON.stringify({ cli: ['/n/node'] });
    const me = process.getuid?.();
    if (me === undefined) return; // Windows: no uid to compare.
    expect(readLaunchFile(['x'], () => ({ text, owner: { uid: me + 1, mode: 0o100600 } }))).toBeNull();
    expect(readLaunchFile(['x'], () => ({ text, owner: { uid: me, mode: 0o100666 } }))).toBeNull();
    expect(readLaunchFile(['x'], () => ({ text, owner: { uid: me, mode: 0o100620 } }))).toBeNull();
    expect(readLaunchFile(['x'], () => ({ text, owner: { uid: me, mode: 0o100644 } }))?.cli).toEqual(['/n/node']);
    expect(untrustedLaunchFile({ uid: 7, mode: 0o666 }, null)).toBeNull();
  });

  it('skips a launch.json that is a folder', () => {
    mkdirSync(join(scratch, 'dir.json'));
    expect(readLaunchFile([join(scratch, 'dir.json')])).toBeNull();
  });

  it('falls back to harbor on PATH, plus the usual folders, when there is no launch file', () => {
    expect(cliInvocation(null, { PATH: '/usr/bin' }, '/u/me', 'darwin').env['PATH']).toBe(
      '/usr/bin:/opt/homebrew/bin:/usr/local/bin:/u/me/.local/bin:/u/me/.npm-global/bin:/usr/bin:/bin'
    );
    expect(readLaunchFile([join(scratch, 'none.json')])).toBeNull();
    expect(cliInvocation(null, {}, '/u/me', 'darwin').command).toBe('harbor');
    expect(cliInvocation(null, {}, '/u/me', 'linux').command).toBe('harbor');
  });

  it('says to update when the harbor command has no knowledge scan yet', async () => {
    await expect(runScan(said(1, 'harbor: there is no command "knowledge". Run harbor help.\n'))).rejects.toThrow(
      'This version of the harbor command cannot scan your rules yet. Run harbor update in your terminal, then scan again.'
    );
    await expect(runScan(said(127))).rejects.toThrow(/could not find the harbor command.*harbor app once/);
    // What went wrong, why (the CLI's last line), and the way out.
    await expect(runScan(said(1, 'harbor: the app at localhost did not answer.\n'))).rejects.toThrow(
      'The scan did not finish: the app at localhost did not answer. Run harbor doctor in your terminal to see why, then scan again.'
    );
    await expect(runScan(said(0))).resolves.toEqual({ files: [], makeable: [], repos: [], projects: [], agents: {} });
  });

  it('takes the files an edit may touch from the scan output itself', async () => {
    const snapshot = {
      items: [
        { source: { path: '/u/me/repo/CLAUDE.md' }, loadedBy: ['claude', 'cursor'] },
        { source: { path: '/u/me/repo/CLAUDE.md' }, loadedBy: ['claude'] },
        { source: { path: null }, loadedBy: 'claude' },
      ],
      files: [{ path: '/u/me/repo/AGENTS.md' }, { path: 'relative.md' }],
      repos: [{ id: 'r', name: 'repo', path: '/u/me/repo' }, null],
      // Files an agent reads that Give may make: only full paths count.
      giveFiles: [
        { agent: 'gemini', repoId: 'r', path: '/u/me/repo/GEMINI.md' },
        { agent: 'codex', repoId: 'r', path: 'AGENTS.md' },
      ],
    };
    await expect(runScan(said(0, '', JSON.stringify(snapshot)))).resolves.toEqual({
      files: ['/u/me/repo/CLAUDE.md', '/u/me/repo/AGENTS.md'],
      makeable: ['/u/me/repo/GEMINI.md'],
      repos: ['/u/me/repo'],
      projects: [{ id: 'r', name: 'repo', path: '/u/me/repo' }],
      agents: { claude: 2, cursor: 1 },
    });
    await expect(runScan(said(0, '', 'not json'))).resolves.toEqual({ files: [], makeable: [], repos: [], projects: [], agents: {} });
  });

  it('runs a real harbor command and reads its answer', async () => {
    // A Node script, run by this Node with no shell: the same on every system.
    const fake = join(scratch, 'harbor.mjs');
    writeFileSync(
      fake,
      [
        'const [verb] = process.argv.slice(2);',
        'if (verb === "knowledge") { process.stderr.write(\'harbor: there is no command "knowledge".\\n\'); process.exit(2); }',
        'if (verb === "open") { process.stdout.write(\'{"url":"http://localhost:4199/auth/once?t=x","local":true,"opened":false}\\n\'); process.exit(0); }',
        'if (verb === "local") { process.stderr.write(`harbor: Postgres would not start on ${process.env.HARBOR_LOCAL_PORT}\\n`); process.exit(1); }',
        'process.exit(9);',
      ].join('\n')
    );
    const run = systemRunCli(cliInvocation({ cli: [process.execPath, fake], env: {} }, { PATH: process.env['PATH'] ?? '' }));
    await expect(runScan(run)).rejects.toBeInstanceOf(CliError);
    await expect(signInLink(run)).resolves.toBe('http://localhost:4199/auth/once?t=x');
    // It starts the app on the port the window opens next, not the CLI's default.
    await expect(startLocalApp(run, 'http://localhost:4210')).rejects.toThrow(
      'Harbor could not start: Postgres would not start on 4210 Run harbor doctor'
    );

    const missing = systemRunCli(cliInvocation({ cli: [join(scratch, 'nope')], env: {} }, {}));
    await expect(runScan(missing)).rejects.toThrow(/could not find the harbor command/);
  });
});

describe('the local app', () => {
  let server: Server | null = null;
  afterEach(async () => {
    if (server) await new Promise<void>((done) => server!.close(() => done()));
    server = null;
  });

  const jwt = (expSeconds: number): string => {
    const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${part({ alg: 'none' })}.${part({ exp: expSeconds })}.sig`;
  };

  const signIn = (apiUrl: string, token: string): void => {
    writeFileSync(
      join(process.env['HARBOR_HOME']!, 'auth.json'),
      JSON.stringify({ runnerToken: token, workspaceId: 'w', workspaceName: 'Me', apiUrl, edition: 'local', signedInAt: new Date().toISOString() })
    );
  };

  it('takes its address from the saved sign-in, and refuses one that is not this machine', async () => {
    signIn('http://localhost:4199/v1', jwt(Date.now() / 1000 + 3600));
    expect(await appOrigin({})).toEqual({ origin: 'http://localhost:4199', apiUrl: 'http://localhost:4199/v1' });
    await expect(appOrigin({ HARBOR_WEB_URL: 'https://harbor.example.com', HARBOR_API_URL: 'https://harbor.example.com/v1' })).rejects.toBeInstanceOf(
      NotLocalError
    );
  });

  it('counts open findings with the saved token, and says nothing when it cannot', async () => {
    const seen: string[] = [];
    server = createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization ?? ''}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }]));
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const token = jwt(Date.now() / 1000 + 3600);
    signIn(apiUrl, token);

    expect(await needsYouCount(apiUrl)).toBe(3);
    expect(seen).toEqual([`/v1/knowledge/findings?status=open Bearer ${token}`]);

    signIn(apiUrl, jwt(Date.now() / 1000 - 60));
    expect(await needsYouCount(apiUrl)).toBeNull();
    expect(seen).toHaveLength(1);
  });
});

describe('Report a problem', () => {
  it("uses the CLI's issueUrlFor: a filled-in bug report on gethrbr/harbor with no paths or user name", async () => {
    const home = process.env['HOME'] ?? '';
    const link = await issueUrlFor('the Harbor app', [
      { name: 'last failure', message: `Could not write ${join(home, 'acme', 'CLAUDE.md')}: EACCES` },
    ]);
    const url = new URL(link);
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/gethrbr/harbor/issues/new');
    expect(url.searchParams.get('template')).toBe('bug_report.yml');
    expect(url.searchParams.get('title')).toBe('the Harbor app: last failure fails');
    expect(link).not.toContain(encodeURIComponent(home));
    expect(decodeURIComponent(link)).not.toContain(home);
    expect(await issueUrlFor('the Harbor app', [])).not.toContain('last%20failure');
  });
});

describe('openPath', () => {
  it('opens rules files, shows other files in their folder, and ignores the rest', async () => {
    const md = join(scratch, 'CLAUDE.md');
    const rules = join(scratch, '.cursorrules');
    const script = join(scratch, 'run.command');
    for (const file of [md, rules, script]) writeFileSync(file, 'x');
    expect(await openAction(md)).toEqual({ kind: 'open', path: md });
    expect(await openAction(rules)).toEqual({ kind: 'open', path: rules });
    expect(await openAction(script)).toEqual({ kind: 'reveal', path: script });
    expect(await openAction(scratch)).toEqual({ kind: 'none' });
    expect(await openAction('CLAUDE.md')).toEqual({ kind: 'none' });
    expect(await openAction(`${scratch}/x/../CLAUDE.md`)).toEqual({ kind: 'none' });
    expect(await openAction(42)).toEqual({ kind: 'none' });
  });
});

describe('the rules watcher', () => {
  it('asks for one scan after a burst of changes to a watched file', async () => {
    const file = join(scratch, 'CLAUDE.md');
    writeFileSync(file, 'a');
    let scans = 0;
    const watcher = rulesWatcher(() => {
      scans += 1;
    }, 100);
    watcher.set([file]);
    try {
      await new Promise((done) => setTimeout(done, 50));
      writeFileSync(file, 'b');
      writeFileSync(file, 'c');
      await new Promise((done) => setTimeout(done, 400));
      expect(scans).toBe(1);
      watcher.set([]);
      writeFileSync(file, 'd');
      await new Promise((done) => setTimeout(done, 300));
      expect(scans).toBe(1);
    } finally {
      watcher.close();
    }
  });
});
