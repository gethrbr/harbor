// The command guardrail engine (`hooks/_guardrail.mjs`), imported in process from the source
// file: how a matcher reads a resolved call, how the two rule files merge, what one command
// fires and which rule stops it, and the words a refused agent reads. Each test gets its own
// HARBOR_HOME and a fresh module, because the rule and ledger paths are fixed at import.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Candidate, ResolvedCall } from '../hooks/_guardrail.mjs';

type Guardrail = typeof import('../hooks/_guardrail.mjs');
type AllowOnce = typeof import('../hooks/_allow-once.mjs');

const ORIGIN = 'https://github.com/acme/widgets';

let home: string;
let g: Guardrail;
let allowOnce: AllowOnce;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-guardrail-unit-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  g = await import('../hooks/_guardrail.mjs');
  allowOnce = await import('../hooks/_allow-once.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const call = (program: string, ...argv: string[]): ResolvedCall => ({ program, argv });
const byId = (id: string): Candidate => {
  const found = g.CANDIDATES.find((c) => c.id === id);
  if (!found) throw new Error(`no candidate ${id}`);
  return found;
};
const synced = (body: Record<string, unknown>): void => writeFileSync(g.GUARDRAIL_SYNCED_PATH, JSON.stringify(body));
const local = (rules: unknown[]): void => writeFileSync(g.GUARDRAIL_RULES_PATH, JSON.stringify({ rules }));
const fires = (): Array<Record<string, unknown>> =>
  existsSync(g.GUARDRAIL_FIRES_PATH)
    ? readFileSync(g.GUARDRAIL_FIRES_PATH, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

describe('matches', () => {
  it.each<[string, ResolvedCall, boolean]>([
    ['git-push-force', call('git', '-C', '/work/repo', 'push', '-f', 'origin', 'main'), true],
    ['git-push-force', call('git', 'push', '--force-with-lease=main:abc'), true],
    ['git-push-force', call('git', 'push', 'origin', '+main'), true],
    ['git-push-force', call('git', 'log', '--oneline', 'push', '-f'), false],
    ['git-commit-no-verify', call('git', 'commit', '-nm', 'x'), true],
    ['git-commit-no-verify', call('git', 'commit', '-mn'), false],
    ['git-checkout-paths', call('git', 'checkout', '--', 'a.ts'), true],
    ['git-checkout-paths', call('git', 'checkout', '--'), false],
    ['git-checkout-paths', call('git', 'checkout', 'main'), false],
    ['npm-publish', call('pnpm', 'publish'), true],
    ['npm-publish', call('npm', 'pub'), true],
    ['terraform-apply', call('tofu', 'apply'), true],
    ['docker-compose-down-volumes', call('docker', 'compose', '-f', 'x.yml', 'down', '-v'), true],
    ['kubectl-delete', call('kubectl', '-n', 'prod', 'delete', 'pod', 'x'), true],
    ['prisma-migrate-dev-applies', call('prisma', 'migrate', 'dev', '--create-only'), false],
    ['prisma-migrate-dev-applies', call('prisma', 'migrate', 'dev'), true],
    ['git-branch-force-delete', call('git', 'branch', '-D', 'x'), true],
  ])('%s against %j is %s', (id, resolved, expected) => {
    expect(g.matches(byId(id), resolved)).toBe(expected);
  });

  it('reads rm -R and --recursive as rm -r, scoped by what the targets are', () => {
    const rm = byId('rm-recursive');
    expect(g.matches(rm, call('rm', '-R', 'src'), 'rm -R src')).toBe(true);
    expect(g.matches(rm, call('rm', '--recursive', '/tmp/x'), 'rm --recursive /tmp/x')).toBe(false);
    expect(g.matches(rm, call('rm', '-rf', 'node_modules'), 'rm -rf node_modules')).toBe(false);
  });

  it('counts a value glued to a long flag the rule names, and nowhere else', () => {
    const rule: Candidate = { id: 'deploy-prod', program: 'deploy', flags: ['--env', 'prod'] };
    expect(g.matches(rule, call('deploy', '--env=prod'))).toBe(true);
    expect(g.matches(rule, call('deploy', '--env=staging', '--profile=prod'))).toBe(false);
  });

  it('compares the program by basename on both sides, and treats junk as no match', () => {
    expect(g.matches({ id: 'x', program: '/usr/bin/rm' }, call('rm', 'a'))).toBe(true);
    expect(g.matches(null, call('rm'))).toBe(false);
    expect(g.matches({ id: 'x', program: 'rm' }, null)).toBe(false);
    expect(g.matches({ id: 'x', program: 'rm', targetClass: 'nonsense' }, call('rm', 'a'))).toBe(true);
  });

  it('lists the candidates a call matches', () => {
    expect(g.candidatesFor(call('git', 'reset', '--hard')).map((c) => c.id)).toEqual(['git-reset-hard']);
  });
});

describe('operandsOf and aboutTargets', () => {
  it('slices past the subcommand and afterToken, flags removed', () => {
    expect(g.operandsOf(byId('git-checkout-paths'), call('git', 'checkout', '-q', '--', 'a', '-x', 'b'))).toEqual(['a', 'b']);
    expect(g.operandsOf(byId('git-checkout-paths'), call('git', 'checkout', 'main'))).toEqual([]);
    expect(g.operandsOf(null, null)).toEqual([]);
  });

  it('is about targets only with a targetClass or a positional count', () => {
    expect(g.aboutTargets(byId('rm-recursive'))).toBe(true);
    expect(g.aboutTargets(byId('git-restore-paths'))).toBe(true);
    expect(g.aboutTargets(byId('git-reset-hard'))).toBe(false);
    expect(g.aboutTargets(null)).toBe(false);
  });
});

describe('the rule files', () => {
  it('reads a missing, broken or wrong-shaped file as no rules', () => {
    expect(g.loadRules()).toEqual([]);
    writeFileSync(g.GUARDRAIL_RULES_PATH, '{half');
    expect(g.loadRules()).toEqual([]);
    writeFileSync(g.GUARDRAIL_RULES_PATH, JSON.stringify({ rules: [null, { id: '' }, { id: 'ok' }, { id: 3 }] }));
    expect(g.loadRules()).toEqual([{ id: 'ok' }]);
  });

  it("joins a Space's rules only in a repo bound to that Space", () => {
    synced({
      rules: [{ id: 'ws-rule', mode: 'block' }],
      repoSpaces: { [ORIGIN]: 'sp_1', 'https://github.com/acme/other': '' },
      spaceRules: [
        { id: 'sp-rule', spaceId: 'sp_1' },
        { id: 'old-rule', projectId: 'sp_1' },
        { id: 'elsewhere', spaceId: 'sp_2' },
      ],
    });
    expect(g.spaceRulesFor(ORIGIN).map((r) => r.id)).toEqual(['sp-rule', 'old-rule']);
    expect(g.spaceRulesFor('https://github.com/acme/other')).toEqual([]);
    expect(g.spaceRulesFor('https://github.com/acme/unbound')).toEqual([]);
    expect(g.spaceRulesFor('')).toEqual([]);
    expect(g.ruleLayers().synced.map((r) => r.id)).toEqual(['ws-rule']);
    synced({ rules: [], repoSpaces: ['not a map'] });
    expect(g.spaceRulesFor(ORIGIN)).toEqual([]);
  });

  it('merges local over synced field by field', () => {
    synced({ rules: [{ id: 'r', program: 'deploy', mode: 'block', why: 'synced why' }] });
    local([{ id: 'r', mode: 'observe' }]);
    expect(g.allRules()).toEqual([{ id: 'r', program: 'deploy', mode: 'observe', why: 'synced why' }]);
  });

  it('names the rules this machine put on a weaker mode', () => {
    const overrides = g.localOverrides({
      synced: [{ id: 'a', mode: 'block' }, { id: 'b', mode: 'hold' }, { id: 'c' }],
      local: [{ id: 'a', mode: 'observe' }, { id: 'b', mode: 'block' }, { id: 'c', mode: 'observe' }, { id: 'd', mode: 'observe' }, { id: 'a' }],
    });
    expect([...overrides]).toEqual([['a', 'observe']]);
  });
});

describe('effectiveCandidates', () => {
  it('arms only what a rule names, and a custom rule needs a program and no other family', () => {
    const merged = g.effectiveCandidates(g.CANDIDATES, [
      { id: 'git-reset-hard', mode: 'BLOCK' },
      { id: 'rm-recursive', mode: 'hold', program: 'rm', flags: ['-r'] },
      { id: 'custom', program: 'deploy', mode: 'weird' },
      { id: 'no-program', mode: 'block' },
      { id: 'two-families', program: 'x', pathGlob: ['**/.env'] },
      { id: 'mcp-tool', program: 'x', mcpTool: 'merge_pull_request' },
      { id: 'mcp-list', program: 'x', mcpApproved: [] },
      null,
    ]);
    expect(merged.map((c) => [c.id, c.mode])).toEqual([
      ['rm-recursive', 'hold'],
      ['git-reset-hard', 'block'],
      ['custom', 'observe'],
    ]);
    const rm = merged.find((c) => c.id === 'rm-recursive');
    expect(rm?.why).toBeUndefined();
    expect(rm?.remedy).toBeUndefined();
    expect(merged.find((c) => c.id === 'git-reset-hard')?.seen).toBe(5);
  });

  it('arms nothing with no rules', () => {
    expect(g.effectiveCandidates(g.CANDIDATES, [])).toEqual([]);
    expect(g.effectiveCandidates(g.CANDIDATES, 'x')).toEqual([]);
    expect(g.effectiveCandidates()).toEqual([]);
  });

  it('reads modes the way the hook acts on them', () => {
    expect(g.allowedMode(null, 'HOLD')).toBe('hold');
    expect(g.allowedMode(null, 'loud')).toBe('observe');
    expect(g.allowedMode(null, undefined)).toBe('observe');
    expect(g.modeOf({ mode: 'block' })).toBe('block');
    expect(g.modeOf({ mode: 'BLOCK' })).toBe('observe');
    expect(g.modeOf(null)).toBe('observe');
  });
});

describe('recordFire', () => {
  it('stamps a fire id and the machine key, and restarts an oversized ledger', () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'machine.json'), JSON.stringify({ id: 'machine-1' }));
    g.recordFire({ candidate: 'a' });
    g.recordFire({ candidate: 'b', fireId: 'mine', machineKey: 'given', agent: 'cursor' });
    const [first, second] = fires();
    expect(first?.machineKey).toBe('machine-1');
    expect(typeof first?.fireId).toBe('string');
    expect(second).toMatchObject({ fireId: 'mine', machineKey: 'given', agent: 'cursor' });
    writeFileSync(g.GUARDRAIL_FIRES_PATH, 'x'.repeat(600 * 1024));
    g.recordFire({ candidate: 'c' });
    expect(fires().map((f) => f.candidate)).toEqual(['c']);
  });

  it('writes no machine key when machine.json is missing', () => {
    g.recordFire({ candidate: 'a' });
    expect(fires()[0]).not.toHaveProperty('machineKey');
    expect(g.machineKey()).toBe('');
  });
});

describe('observeCommand', () => {
  it('counts every match and stops on the strongest rule', () => {
    synced({ rules: [{ id: 'git-push-force', mode: 'hold' }, { id: 'git-reset-hard', mode: 'block' }, { id: 'npm-publish' }] });
    const result = g.observeCommand('git push -f && git reset --hard && npm publish', '/repo', 's1', ORIGIN);
    expect(result.fired).toBe(3);
    expect(result.blocking).toMatchObject({ id: 'git-reset-hard', mode: 'block', via: 'command' });
    expect(result.blocking?.code).toMatch(/^[0-9A-Z]{6}$/);
    expect(fires().map((f) => [f.candidate, f.mode, f.originUrl, f.sessionId])).toEqual([
      ['git-push-force', 'hold', ORIGIN, 's1'],
      ['git-reset-hard', 'block', ORIGIN, 's1'],
      ['npm-publish', 'observe', ORIGIN, 's1'],
    ]);
  });

  it('files the targets of a rule about targets, and marks a local downgrade', () => {
    synced({ rules: [{ id: 'rm-recursive', mode: 'block' }] });
    local([{ id: 'rm-recursive', mode: 'observe' }]);
    const result = g.observeCommand('rm -rf src lib', '/repo', 7, null);
    expect(result.blocking).toBeNull();
    expect(fires()[0]).toMatchObject({ candidate: 'rm-recursive', mode: 'observe', localMode: 'observe', targetClass: 'source', operandCount: 2, sessionId: '', originUrl: '' });
  });

  it('decides without writing when told not to record', () => {
    synced({ rules: [{ id: 'git-reset-hard', mode: 'block' }] });
    expect(g.observeCommand('git reset --hard', '/repo', 's', ORIGIN, { record: false }).blocking?.id).toBe('git-reset-hard');
    expect(fires()).toEqual([]);
  });

  it("lets the call through on a person's allow-once, spends it, and files their reason", () => {
    synced({ rules: [{ id: 'git-reset-hard', mode: 'block' }] });
    const command = 'git reset --hard';
    const code = allowOnce.refusalCode('git-reset-hard', command);
    allowOnce.grantAllowOnce({ code, ruleId: 'git-reset-hard' }, '  the person\n said so  ');
    const lifted = g.observeCommand(command, '/repo', 's', ORIGIN, { allowOnce: true });
    expect(lifted.blocking).toBeNull();
    expect(fires()[0]?.exceptionReason).toBe('the person said so');
    expect(g.observeCommand(command, '/repo', 's', ORIGIN, { allowOnce: true }).blocking?.id).toBe('git-reset-hard');
  });

  it('counts nothing with no rules armed', () => {
    expect(g.observeCommand('git reset --hard', '/repo', 's', ORIGIN)).toEqual({ fired: 0, blocking: null, liftedStop: null });
  });
});

describe('settle and exceptionFields', () => {
  const stopper = (id: string, mode: string, code: string): Candidate & { code: string } => ({ id, mode, code });

  it('stops on block over hold, and on the rule with no grant', () => {
    expect(g.settle([], true)).toEqual({ stop: null, lifted: null });
    expect(g.settle([stopper('a', 'hold', 'C1'), stopper('b', 'block', 'C2')], false).stop?.id).toBe('b');
    allowOnce.grantAllowOnce({ code: 'C2', ruleId: 'b' }, 'ok');
    expect(g.settle([stopper('a', 'hold', 'C1'), stopper('b', 'block', 'C2')], true).stop?.id).toBe('a');
  });

  it('reads the reason a person gave for one code, bounded', () => {
    const lifted = new Map([['C1', { code: 'C1', reason: 'r'.repeat(300) }]]);
    expect(g.exceptionFields(lifted, 'C1').exceptionReason).toHaveLength(g.EXCEPTION_REASON_MAX);
    expect(g.exceptionFields(lifted, 'C2')).toEqual({});
    expect(g.exceptionFields(null, 'C1')).toEqual({});
  });
});

describe('remedies and refusals', () => {
  it('knows whether a rule has a remedy at all', () => {
    expect(g.hasRemedy(byId('rm-recursive'))).toBe(true);
    expect(g.hasRemedy(byId('git-reset-hard'))).toBe(false);
    expect(g.hasRemedy({ id: 'x', remedy: { run: '  ' } })).toBe(false);
  });

  it('renders targets quoted the way the shell reads them', () => {
    const rule = { ...byId('rm-recursive'), targets: ['src', '$TMPHOME', '${DIR}/x', '~', '~/', "~/my dir", "a'b; rm -rf /", ''] };
    const remedy = g.remedyOf(rule);
    expect(remedy?.run).toBe(`D=$(mktemp -d) && mv src "$TMPHOME" "\${DIR}/x" ~ ~/ ~/'my dir' 'a'\\''b; rm -rf /' "$D" && echo "moved to $D"`);
    expect(remedy?.cwd).toBeNull();
    expect(g.remedyOf({ ...byId('rm-recursive'), targets: [] })).toBeNull();
    expect(g.remedyOf(byId('git-reset-hard'))).toBeNull();
    expect(g.remedyOf(null)).toBeNull();
  });

  it("offers a remedy that runs a repo's script only where the script is", async () => {
    const shadow = byId('prisma-migrate-diff-shadow');
    expect(g.remedyOf(shadow)).toBeNull();
    const repo = await mkdtemp(join(tmpdir(), 'harbor-guardrail-repo-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      expect(g.remedyOf(shadow, { cwd: repo })).toBeNull();
      mkdirSync(join(repo, 'packages', 'backend', 'scripts'), { recursive: true });
      writeFileSync(join(repo, 'packages', 'backend', 'scripts', 'db.sh'), '#!/bin/sh\n');
      expect(g.remedyOf(shadow, { cwd: repo })).toMatchObject({ run: './scripts/db.sh diff', cwd: 'packages/backend' });
      expect(g.reasonFor(shadow, { cwd: repo })).toContain('Run this instead:\n\n    cd packages/backend && ./scripts/db.sh diff');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('tells a refused agent what the command does, the code, and who lifts it', () => {
    const text = g.reasonFor({ ...byId('rm-recursive'), mode: 'block', targets: ['src'] }, { code: 'K7Q2XM' });
    expect(text).toContain('This deletes the named trees');
    expect(text).toContain('Run this instead:\n\n    D=$(mktemp -d) && mv src "$D"');
    expect(text).toContain('Blocked by the rm-recursive guardrail.');
    expect(text).toContain('harbor allow-once K7Q2XM --because "why"');
    expect(text.endsWith('A person can still run it in their own terminal.')).toBe(true);
  });

  it('says a hold needs a person, and words a host prompt for approval', () => {
    const held = g.reasonFor({ id: 'r', mode: 'hold' });
    expect(held).toContain('Held by the r guardrail. A person must confirm this call');
    expect(held).not.toContain('Code ');
    expect(g.reasonFor({ id: 'r', mode: 'hold' }, { asks: true, code: 'AB12CD' })).toBe(
      'Held by the r guardrail. It runs only if you approve it here. If the rule is wrong, run `harbor dispute AB12CD "why"`.',
    );
    expect(g.reasonFor(null, { asks: true })).toBe('Blocked by the a guardrail guardrail. It runs only if you approve it here.');
  });
});
