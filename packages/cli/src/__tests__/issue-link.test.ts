import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Check } from '../render.js';

type IssueLinkModule = typeof import('../issue-link.js');
type DoctorModule = typeof import('../commands/doctor.js');

let home: string;
let link: IssueLinkModule;
let doctor: DoctorModule;

const FACTS = {
  osName: 'darwin',
  osRelease: '25.1.0',
  arch: 'arm64',
  nodeVersion: '22.12.0',
  harborVersion: '0.7.7',
  edition: 'local',
  agents: ['codex', 'claude'] as const,
};

/** Made-up private strings, the kind a real failure message can carry. */
const FAKE_HOME = '/Users/jdoe-example';
const FAKE_USER = 'jdoe-example';
const FAKE_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';

function fields(url: string): URLSearchParams {
  const parsed = new URL(url);
  expect(parsed.origin + parsed.pathname).toBe('https://github.com/gethrbr/harbor/issues/new');
  return parsed.searchParams;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-issue-link-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  vi.stubEnv('PATH', join(home, 'no-bins-here'));
  vi.resetModules();
  link = await import('../issue-link.js');
  doctor = await import('../commands/doctor.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('buildIssueUrl', () => {
  it('fills the bug_report.yml fields by their ids', () => {
    const url = link.buildIssueUrl({
      command: 'harbor doctor',
      failures: [{ name: 'Signed in', message: 'no credential on this machine' }],
      facts: FACTS,
    });
    const q = fields(url);
    expect(q.get('template')).toBe('bug_report.yml');
    expect(q.get('title')).toBe('harbor doctor: Signed in fails');
    expect(q.get('what')).toContain('"Signed in": no credential on this machine');
    expect(q.get('steps')).toContain('1. harbor doctor');
    expect(q.get('version')).toBe('0.7.7');
    expect(q.get('agent')).toBe('Claude Code,Codex');
    expect(q.get('os')).toBe('macOS (Darwin 25.1.0, arm64), Node 22.12.0');
    const block = q.get('doctor') ?? '';
    expect(block).toContain('Edition: local');
    expect(block).toContain('Agents found: Claude Code, Codex');
    expect(block).toContain('Signed in: no credential on this machine');
  });

  it('uses only ids the template declares', async () => {
    const { readFile } = await import('node:fs/promises');
    const template = await readFile(
      new URL('../../../../.github/ISSUE_TEMPLATE/bug_report.yml', import.meta.url),
      'utf8'
    );
    const ids = [...template.matchAll(/^\s+id:\s*(\S+)/gm)].map((m) => m[1]);
    const q = fields(link.buildIssueUrl({ command: 'harbor doctor', failures: [{ name: 'A', message: 'b' }], facts: FACTS }));
    for (const key of q.keys()) {
      if (key === 'template' || key === 'title') continue;
      expect(ids).toContain(key);
    }
  });

  it('removes paths, names, emails, URLs and tokens from every field', () => {
    const message =
      `could not read ${FAKE_HOME}/work/acme-secret-repo/CLAUDE.md or ~/.harbor/auth.json ` +
      `for ${FAKE_USER} (jdoe@example.com) at https://internal.example.com/v1 ` +
      `in workspace "Acme Corp" from acme/secret-repo with token ${FAKE_TOKEN} ` +
      `and bearer ${FAKE_JWT}, also C:\\Users\\jdoe\\x and ./local/thing; 3/4 recalls counted`;
    const url = link.buildIssueUrl({
      command: 'harbor doctor',
      failures: [{ name: 'Signed in', message }],
      facts: FACTS,
      privateWords: [FAKE_HOME, FAKE_USER],
    });
    const decoded = [...fields(url).values()].join('\n');
    for (const secret of [
      'jdoe',
      'acme',
      'Acme',
      'example.com',
      'auth.json',
      'CLAUDE.md',
      '.harbor',
      'ghp_',
      FAKE_JWT,
      'eyJ',
      'internal',
      'Users',
      'local/thing',
    ]) {
      expect(decoded).not.toContain(secret);
    }
    // What is left is still a readable sentence.
    expect(decoded).toContain('could not read <path>');
    expect(decoded).toContain('<email>');
    expect(decoded).toContain('<url>');
    expect(decoded).toContain('<secret>');
    expect(decoded).toContain('"<name>"');
    expect(decoded).toContain('3/4 recalls counted');
  });

  it("keeps Harbor's own words when the login name is an ordinary word, and still hides the home", () => {
    const message =
      "Harbor's database (Postgres) does not run as an administrator, and this terminal was opened with " +
      '"Run as administrator", so the app cannot start. Run harbor local again.';
    for (const login of ['harbor', 'admin', 'user', 'test']) {
      const winHome = `C:\\Users\\${login}`;
      const url = link.buildIssueUrl({
        command: 'harbor local',
        failures: [{ name: 'Setup', message: `${message} Log: ${winHome}\\.harbor\\local\\server.log` }],
        facts: FACTS,
        privateWords: [winHome, login],
      });
      const decoded = [...fields(url).values()].join('\n');
      expect(decoded).not.toContain('<user>');
      expect(decoded).toContain("Harbor's database (Postgres)");
      expect(decoded).toContain('"Run as administrator"');
      expect(decoded).toContain('Run harbor local again');
      expect(decoded).toContain('harbor local: Setup fails');
      // The home folder and the path under it are gone.
      expect(decoded).not.toContain(winHome);
      expect(decoded).not.toContain('server.log');
    }
  });

  it('still hides a login name that is not an ordinary word, wherever it stands', () => {
    const url = link.buildIssueUrl({
      command: 'harbor local',
      failures: [{ name: 'Setup', message: 'Harbor could not start for jdoe-example on WIN-1\\jdoe-example' }],
      facts: FACTS,
      privateWords: ['C:\\Users\\jdoe-example', 'jdoe-example'],
    });
    const decoded = [...fields(url).values()].join('\n');
    expect(decoded).not.toContain('jdoe');
    expect(decoded).toContain('Harbor could not start for <user>');
  });

  it('hides quoted text unless it is a label Harbor itself quotes', () => {
    expect(link.scrubText('opened with "Run as administrator" in "Acme Corp"')).toBe(
      'opened with "Run as administrator" in "<name>"'
    );
    expect(link.scrubText('“Run as Administrator”')).toBe('“Run as Administrator”');
  });

  it('never lets a fact field carry free text', () => {
    const url = link.buildIssueUrl({
      command: 'harbor doctor',
      failures: [],
      facts: { ...FACTS, osRelease: `25.1 ${FAKE_HOME}`, harborVersion: '/tmp/x', edition: 'mine' },
    });
    const decoded = [...fields(url).values()].join('\n');
    expect(decoded).not.toContain(FAKE_HOME);
    expect(decoded).not.toContain('/tmp/x');
    expect(decoded).toContain('Edition: unknown');
  });

  it('stays under the length cap and keeps the first failure', () => {
    const huge = 'ü'.repeat(5000);
    const failures = Array.from({ length: 20 }, (_, i) => ({ name: `Check ${i} ${huge}`, message: huge }));
    const url = link.buildIssueUrl({ command: 'harbor doctor', failures, facts: FACTS });
    expect(url.length).toBeLessThanOrEqual(link.MAX_ISSUE_URL_LENGTH);
    expect(fields(url).get('title')).toContain('Check 0');
  });

  it('drops a token the clip cuts in half, so its prefix never leaks', () => {
    // A made-up 40-character token, placed so the 600-character clip before
    // scrubbing lands 3 characters past `ghp_`, below the pattern's minimum.
    const token = `ghp_${'Zq9X'.repeat(9)}`;
    expect(token).toHaveLength(40);
    const filler = 'word '.repeat(118);
    expect(filler).toHaveLength(590);
    const url = link.buildIssueUrl({
      command: 'harbor doctor',
      failures: [{ name: 'Signed in', message: `${filler}${token}` }],
      facts: FACTS,
    });
    const decoded = [...fields(url).values()].join('\n');
    expect(decoded).not.toContain('ghp_');
    expect(decoded).not.toMatch(/Zq|q9|9X/);
    // The same through scrubText's own clip, at a cut a few characters in.
    const scrubbed = link.scrubText(`${filler}${token}`, [], 597);
    expect(scrubbed).not.toContain('ghp');
    expect(scrubbed.endsWith('word...')).toBe(true);
  });

  it('scrubs a 100 KB message with no separators in under 50 ms', () => {
    // Shapes that made the old patterns rescan a run once per character.
    const shapes = ['a.', 'a-', 'a@', 'a+', '1/', 'a/', 'ab'].map((unit) => unit.repeat(50_000));
    for (const text of shapes) {
      // Unclipped: the patterns themselves must be linear.
      const start = performance.now();
      link.scrubText(text, [FAKE_HOME, FAKE_USER], Number.POSITIVE_INFINITY);
      expect(performance.now() - start).toBeLessThan(50);
      // And the way a report runs it, clipped before any pattern.
      const viaUrl = performance.now();
      link.buildIssueUrl({ command: 'harbor doctor', failures: [{ name: 'Big', message: text }], facts: FACTS });
      expect(performance.now() - viaUrl).toBeLessThan(50);
    }
  });

  it('lists at most five failures and counts the rest', () => {
    const failures = Array.from({ length: 7 }, (_, i) => ({ name: `Check ${i}`, message: 'broken' }));
    const block = fields(link.buildIssueUrl({ command: 'harbor doctor', failures, facts: FACTS })).get('doctor') ?? '';
    expect(block).toContain('Check 4: broken');
    expect(block).not.toContain('Check 5');
    expect(block).toContain('and 2 more');
  });
});

describe('collectIssueFacts', () => {
  it('reads agents from the scratch home only, by name', async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    const facts = await link.collectIssueFacts({ home });
    expect(facts.agents).toEqual(['codex']);
    expect(facts.edition).toBe('not set up');
    expect(facts.nodeVersion).toBe(process.versions.node);
  });
});

describe('harbor doctor', () => {
  const ok: Check = { label: 'Endpoint', state: 'ok', detail: 'fine' };
  const fail: Check = { label: 'Hooks', state: 'fail', detail: `not installed in ${FAKE_HOME}`, fix: 'harbor init' };
  const neverSetUp: Check = { label: 'Signed in', state: 'fail', detail: 'no credential on this machine', fix: 'harbor local' };

  it('prints no report line when every check passes', async () => {
    const url = await doctor.doctorIssueUrl([ok], home);
    expect(url).toBeNull();
    expect(doctor.renderDoctorText([ok], url)).not.toContain('Report it');
  });

  it('prints one plain "Report it" line when a check fails', async () => {
    const url = await doctor.doctorIssueUrl([ok, fail], home);
    expect(url).not.toBeNull();
    const text = doctor.renderDoctorText([ok, fail], url);
    const lines = text.split('\n').filter((line) => line.startsWith('Report it: '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(`Report it: ${url}`);
    expect(decodeURIComponent(url ?? '')).not.toContain('jdoe');
  });

  // A new user's first `harbor doctor`, before `harbor local`: every check fails
  // because nothing is set up, which is not a bug (2026-12-09 install test).
  it('on a machine never set up: leads with how to set it up and offers no bug report', async () => {
    const report = await doctor.runDoctor({
      cwd: home,
      endpoints: { apiUrl: 'http://127.0.0.1:59999/v1', mcpUrl: 'http://127.0.0.1:59999/mcp', webUrl: 'http://127.0.0.1:59999' },
      offline: true,
      home,
    });
    expect(doctor.notSetUp(report.checks)).toBe(true);
    const url = await doctor.doctorIssueUrl(report.checks, home);
    expect(url).toBeNull();
    const text = doctor.renderDoctorText(report.checks, url);
    expect(text.startsWith(doctor.NOT_SET_UP_LEAD)).toBe(true);
    expect(text).not.toContain('Report it');
  });

  it('a set-up machine with a failed check still gets the report line', async () => {
    expect(doctor.notSetUp([ok, fail])).toBe(false);
    expect(doctor.notSetUp([ok, neverSetUp])).toBe(true);
    const text = doctor.renderDoctorText([ok, fail], await doctor.doctorIssueUrl([ok, fail], home));
    expect(text).not.toContain(doctor.NOT_SET_UP_LEAD);
    expect(text).toContain('Report it: ');
  });

  it('a failed run on a scratch home makes a filled-in issue', async () => {
    const report = await doctor.runDoctor({
      cwd: home,
      endpoints: { apiUrl: 'http://127.0.0.1:59999/v1', mcpUrl: 'http://127.0.0.1:59999/mcp', webUrl: 'http://127.0.0.1:59999' },
      offline: true,
      home,
    });
    expect(report.checks.some((c) => c.state === 'fail')).toBe(true);
    const url = await link.issueUrlFor('harbor doctor', doctor.failedChecks(report.checks), { home });
    const q = fields(url ?? '');
    expect(q.get('title')).toMatch(/^harbor doctor: .+ fails$/);
    expect(q.get('doctor')).toContain('Edition: not set up');
    const decoded = [...q.values()].join('\n');
    expect(decoded).not.toContain(home);
    expect(decoded).not.toContain('harbor-issue-link-');
  });
});
