// `main` in index.ts: how each verb's words and flags reach its command, what
// a wrong subcommand prints, and the exit code a script reads. The commands are
// mocked at their modules, so nothing here reads a server or this machine's
// agents; their own tests cover what they do. HARBOR_HOME is a scratch folder.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api.js';

const seam = vi.hoisted(() => {
  const names = [
    'runReview', 'runRules', 'runSpaces', 'runHowTos', 'runGuardrails', 'runHandoffs', 'runHome', 'runSettings',
    'runNeeds', 'runHistory', 'runSkills', 'runInstructions', 'runShared', 'runWho', 'runProjects', 'runPlugins',
    'runKnowledge', 'clearKnowledgeCache', 'runOff', 'runOn', 'runCheck', 'runGuardrailTest', 'runAllowOnce',
    'runDispute', 'runStatus', 'runDaily', 'runUninstall', 'runUpdate', 'runDoctor', 'doctorIssueUrl', 'runContext',
    'runAgentContext', 'runScan', 'runBind', 'runLogout', 'runRestore', 'runTelemetry', 'loginToHarbor',
    'refusedCredentialMessage',
  ] as const;
  const fns = {} as Record<(typeof names)[number], ReturnType<typeof vi.fn>>;
  for (const name of names) fns[name] = vi.fn();
  return fns;
});

const rendered = (name: string) => (): string => `rendered by ${name}`;

vi.mock('../commands/review.js', async (orig) => ({ ...(await orig<object>()), runReview: seam.runReview, renderReview: rendered('review') }));
vi.mock('../commands/rules.js', async (orig) => ({ ...(await orig<object>()), runRules: seam.runRules, renderRules: rendered('rules') }));
vi.mock('../commands/spaces.js', async (orig) => ({ ...(await orig<object>()), runSpaces: seam.runSpaces, renderSpaces: rendered('spaces') }));
vi.mock('../commands/howtos.js', async (orig) => ({ ...(await orig<object>()), runHowTos: seam.runHowTos, renderHowTos: rendered('howtos') }));
vi.mock('../commands/guardrails.js', async (orig) => ({ ...(await orig<object>()), runGuardrails: seam.runGuardrails, renderGuardrails: rendered('guardrails') }));
vi.mock('../commands/handoffs.js', async (orig) => ({ ...(await orig<object>()), runHandoffs: seam.runHandoffs, renderHandoffs: rendered('handoffs') }));
vi.mock('../commands/home.js', async (orig) => ({ ...(await orig<object>()), runHome: seam.runHome, renderHome: rendered('home') }));
vi.mock('../commands/settings.js', async (orig) => ({ ...(await orig<object>()), runSettings: seam.runSettings, renderSettings: rendered('settings') }));
vi.mock('../commands/needs.js', async (orig) => ({ ...(await orig<object>()), runNeeds: seam.runNeeds, renderNeeds: rendered('needs') }));
vi.mock('../commands/history.js', async (orig) => ({ ...(await orig<object>()), runHistory: seam.runHistory, renderHistory: rendered('history') }));
vi.mock('../commands/skills.js', async (orig) => ({ ...(await orig<object>()), runSkills: seam.runSkills, renderSkills: rendered('skills') }));
vi.mock('../commands/instructions.js', async (orig) => ({ ...(await orig<object>()), runInstructions: seam.runInstructions, renderInstructions: rendered('instructions') }));
vi.mock('../commands/instructions-shared.js', async (orig) => ({
  ...(await orig<object>()),
  runShared: seam.runShared,
  runWho: seam.runWho,
  renderShared: rendered('shared'),
  renderWho: rendered('who'),
}));
vi.mock('../commands/projects.js', async (orig) => ({ ...(await orig<object>()), runProjects: seam.runProjects, renderProjects: rendered('projects') }));
vi.mock('../commands/plugins.js', async (orig) => ({ ...(await orig<object>()), runPlugins: seam.runPlugins, renderPlugins: rendered('plugins') }));
vi.mock('../commands/knowledge.js', async (orig) => ({
  ...(await orig<object>()),
  runKnowledge: seam.runKnowledge,
  clearKnowledgeCache: seam.clearKnowledgeCache,
  renderKnowledge: rendered('knowledge'),
}));
vi.mock('../commands/toggle.js', async (orig) => ({ ...(await orig<object>()), runOff: seam.runOff, runOn: seam.runOn, renderToggle: rendered('toggle') }));
vi.mock('../commands/check.js', async (orig) => ({ ...(await orig<object>()), runCheck: seam.runCheck, renderCheck: rendered('check') }));
vi.mock('../commands/guardrail-test.js', async (orig) => ({ ...(await orig<object>()), runGuardrailTest: seam.runGuardrailTest, renderGuardrailTest: rendered('guardrail-test') }));
vi.mock('../commands/allow-once.js', async (orig) => ({ ...(await orig<object>()), runAllowOnce: seam.runAllowOnce, renderAllowOnce: rendered('allow-once') }));
vi.mock('../commands/dispute.js', async (orig) => ({ ...(await orig<object>()), runDispute: seam.runDispute, renderDispute: rendered('dispute') }));
vi.mock('../commands/status.js', async (orig) => ({ ...(await orig<object>()), runStatus: seam.runStatus }));
vi.mock('../daily.js', async (orig) => ({ ...(await orig<object>()), runDaily: seam.runDaily, renderDaily: rendered('daily') }));
vi.mock('../commands/uninstall.js', async (orig) => ({ ...(await orig<object>()), runUninstall: seam.runUninstall, renderUninstall: rendered('uninstall') }));
vi.mock('../commands/update.js', async (orig) => ({ ...(await orig<object>()), runUpdate: seam.runUpdate, renderUpdate: rendered('update') }));
vi.mock('../commands/doctor.js', async (orig) => ({
  ...(await orig<object>()),
  runDoctor: seam.runDoctor,
  doctorIssueUrl: seam.doctorIssueUrl,
  renderDoctorText: rendered('doctor'),
}));
vi.mock('../commands/context.js', async (orig) => ({
  ...(await orig<object>()),
  runContext: seam.runContext,
  runAgentContext: seam.runAgentContext,
  renderContext: rendered('context'),
  renderAgentContext: rendered('agent-context'),
  contextToJson: (value: unknown) => value,
}));
vi.mock('../commands/scan.js', async (orig) => ({ ...(await orig<object>()), runScan: seam.runScan, renderScan: rendered('scan'), scanToJson: (value: unknown) => value }));
vi.mock('../commands/bind.js', async (orig) => ({ ...(await orig<object>()), runBind: seam.runBind, renderBind: rendered('bind') }));
vi.mock('../commands/init.js', async (orig) => ({ ...(await orig<object>()), runLogout: seam.runLogout, renderLogout: rendered('logout') }));
vi.mock('../commands/restore.js', async (orig) => ({
  ...(await orig<object>()),
  runRestore: seam.runRestore,
  renderRestore: rendered('restore'),
  systemRestoreDeps: () => ({}),
}));
vi.mock('../commands/telemetry.js', async (orig) => ({ ...(await orig<object>()), runTelemetry: seam.runTelemetry }));
vi.mock('../telemetry.js', async (orig) => ({
  ...(await orig<object>()),
  systemUsageFacts: async () => ({}),
  renderUsageStatus: rendered('telemetry'),
}));
vi.mock('../edition.js', async (orig) => ({ ...(await orig<object>()), loginToHarbor: seam.loginToHarbor }));
vi.mock('../auth/refused.js', async (orig) => ({ ...(await orig<object>()), refusedCredentialMessage: seam.refusedCredentialMessage }));

const { main, reportError, checkedCommand } = await import('../index.js');
const { NotARepoError } = await import('../commands/bind.js');

let out: string;
let err: string;
let home: string;

beforeEach(async () => {
  out = '';
  err = '';
  home = await mkdtemp(join(tmpdir(), 'harbor-index-main-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  });
  for (const fn of Object.values(seam)) fn.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/** The options the mocked command was called with. */
function optionsOf(fn: ReturnType<typeof vi.fn>): Record<string, unknown> {
  expect(fn).toHaveBeenCalledTimes(1);
  return fn.mock.calls[0]![0] as Record<string, unknown>;
}

describe('flags and help', () => {
  it('refuses a near-miss flag and names the real one', async () => {
    expect(await main(['doctor', '--josn'])).toBe(2);
    expect(err).toContain('there is no flag --josn. Did you mean --json?');
    expect(seam.runDoctor).not.toHaveBeenCalled();
  });

  it('names the nearest command for a typo and exits 2', async () => {
    expect(await main(['revew'])).toBe(2);
    expect(err).toContain('there is no command "revew". Did you mean: harbor review?');
  });

  it('prints the help for a new machine, saying it is not set up', async () => {
    expect(await main(['help'])).toBe(0);
    expect(out).toContain('Not set up on this machine yet: run harbor local.');
  });

  it('prints the version from package.json', async () => {
    expect(await main(['--version'])).toBe(0);
    expect(out.trim()).toMatch(/^\d+\.\d+\.\d+/);
    out = '';
    await main(['--version', '--json']);
    expect(JSON.parse(out)).toEqual({ version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
  });
});

describe('console verbs: usage refusals and what reaches the command', () => {
  it.each([
    ['rules', 'bogus'],
    ['howtos', 'bogus'],
    ['guardrails', 'bogus'],
    ['handoffs', 'bogus'],
    ['spaces', 'bogus'],
    ['needs', 'bogus'],
    ['history', 'bogus'],
    ['skills', 'bogus'],
    ['instructions', 'bogus'],
    ['projects', 'bogus'],
    ['telemetry', 'bogus'],
  ])('`harbor %s %s` prints its usage and exits 1 without running', async (verb, sub) => {
    expect(await main([verb, sub])).toBe(1);
    expect(err).toMatch(new RegExp(`harbor ${verb}`));
    expect(out).toBe('');
  });

  it('`harbor memory add` is not a memory action', async () => {
    expect(await main(['memory', 'add', 'x'])).toBe(1);
    expect(seam.runInstructions).not.toHaveBeenCalled();
  });

  it('review: a bad subcommand, approve with no ids, dismiss with no ids, edit with no text', async () => {
    expect(await main(['review', 'nuke'])).toBe(1);
    expect(err).toContain('harbor review [--list]');
    err = '';
    expect(await main(['review', 'approve'])).toBe(1);
    expect(err).toContain('harbor review approve <id> [<id> ...]   or   --all');
    err = '';
    expect(await main(['review', 'dismiss'])).toBe(1);
    expect(err).toBe('harbor review dismiss <id> [<id> ...]\n');
    expect(await main(['review', 'edit', 'r1'])).toBe(1);
    expect(seam.runReview).not.toHaveBeenCalled();
  });

  it('review: lists with no terminal, approves --all, and exits 1 when one failed', async () => {
    seam.runReview.mockResolvedValue({ failures: [] });
    expect(await main(['review'])).toBe(0);
    expect(optionsOf(seam.runReview)).toMatchObject({ action: 'list', ids: [], all: false });
    expect(out).toBe('rendered by review\n');

    seam.runReview.mockReset();
    seam.runReview.mockResolvedValue({ failures: ['r1'] });
    expect(await main(['review', 'approve', '--all'])).toBe(1);
    expect(optionsOf(seam.runReview)).toMatchObject({ action: 'approve', all: true });
  });

  it('rules: passes the words, --archived and the Space', async () => {
    seam.runRules.mockResolvedValue({});
    expect(await main(['rules', 'add', 'use', 'pnpm', '--archived', '--space', 'Shop'])).toBe(0);
    expect(optionsOf(seam.runRules)).toMatchObject({ action: 'add', args: ['use', 'pnpm'], archived: true, space: 'Shop' });
  });

  it('guardrails: defaults to list and passes --because and --yes', async () => {
    seam.runGuardrails.mockResolvedValue({});
    await main(['guardrails', '--because', 'too risky', '--yes']);
    expect(optionsOf(seam.runGuardrails)).toMatchObject({ action: 'list', because: 'too risky', yes: true, interactive: false });
  });

  it('blocked is guardrails under another name', async () => {
    seam.runGuardrails.mockResolvedValue({});
    await main(['blocked']);
    expect(optionsOf(seam.runGuardrails)).toMatchObject({ action: 'list' });
  });

  it('handoffs, howtos and spaces reach their commands with their flags', async () => {
    seam.runHandoffs.mockResolvedValue({});
    seam.runHowTos.mockResolvedValue({});
    seam.runSpaces.mockResolvedValue({});
    await main(['handoffs', '--to-me']);
    await main(['howtos', 'show', 'h1']);
    await main(['spaces', 'rename', 'Old', 'New', '--cwd', '/repo']);
    expect(optionsOf(seam.runHandoffs)).toMatchObject({ action: 'list', toMe: true });
    expect(optionsOf(seam.runHowTos)).toMatchObject({ action: 'show', args: ['h1'] });
    expect(optionsOf(seam.runSpaces)).toMatchObject({ action: 'rename', args: ['Old', 'New'], cwd: '/repo' });
  });

  it('home takes 7, 30 or 90 days only', async () => {
    seam.runHome.mockResolvedValue({});
    expect(await main(['home', '--days', '12'])).toBe(1);
    expect(err).toContain('harbor home [--days 7|30|90]');
    expect(await main(['home', '--days', '7'])).toBe(0);
    expect(optionsOf(seam.runHome)).toMatchObject({ days: 7 });
  });

  it('settings help answers offline; a name and value reach the command joined', async () => {
    expect(await main(['settings', 'help'])).toBe(0);
    expect(out).toContain('harbor settings');
    expect(seam.runSettings).not.toHaveBeenCalled();
    seam.runSettings.mockResolvedValue({});
    await main(['settings', 'capture', 'only', 'manual']);
    expect(optionsOf(seam.runSettings)).toMatchObject({ name: 'capture', value: 'only manual' });
  });

  it('settings with nothing passes no name and no value', async () => {
    seam.runSettings.mockResolvedValue({});
    await main(['settings']);
    const options = optionsOf(seam.runSettings);
    expect('name' in options).toBe(false);
    expect('value' in options).toBe(false);
  });
});

describe('machine verbs: exit codes from results', () => {
  it('needs: fix that failed exits 1; --project carries the cwd', async () => {
    seam.runNeeds.mockResolvedValue({ action: 'fix', outcome: 'failed' });
    expect(await main(['fix', 'fix', 'n1', '--project', 'web', '--cwd', '/r'])).toBe(1);
    expect(optionsOf(seam.runNeeds)).toMatchObject({ action: 'fix', args: ['n1'], project: 'web', cwd: '/r' });
  });

  it('history: undo that did not undo exits 1, and changes is its other name', async () => {
    seam.runHistory.mockResolvedValue({ action: 'undo', outcome: 'refused' });
    expect(await main(['changes', 'undo', '--last'])).toBe(1);
    expect(optionsOf(seam.runHistory)).toMatchObject({ action: 'undo', last: true });
  });

  it('skills and instructions: a failed outcome exits 1', async () => {
    seam.runSkills.mockResolvedValue({ outcome: 'failed' });
    seam.runInstructions.mockResolvedValue({ outcome: 'done' });
    expect(await main(['skills', 'off', 'x', '--all', '--project', 'web'])).toBe(1);
    expect(optionsOf(seam.runSkills)).toMatchObject({ action: 'off', args: ['x'], all: true, project: 'web' });
    expect(await main(['memory'])).toBe(0);
    expect(optionsOf(seam.runInstructions)).toMatchObject({ kind: 'memory', action: 'list' });
  });

  it('instructions shared and who go to their own command', async () => {
    seam.runWho.mockResolvedValue({});
    seam.runShared.mockResolvedValue({ action: 'shared-fix', outcome: 'failed' });
    expect(await main(['instructions', 'who', '--project', 'web'])).toBe(0);
    expect(optionsOf(seam.runWho)).toMatchObject({ all: false, project: 'web' });
    expect(await main(['instructions', 'shared', 'fix', 'a'])).toBe(1);
    expect(optionsOf(seam.runShared)).toMatchObject({ args: ['fix', 'a'] });
  });

  it('plugins: refuses a bad action and a missing name, and exits 1 when refused', async () => {
    expect(await main(['plugins', 'nuke'])).toBe(1);
    expect(err).toContain('harbor plugins [list]');
    err = '';
    expect(await main(['plugins', 'off'])).toBe(1);
    expect(err).toBe('harbor plugins off <name@marketplace> [--yes]\n');
    seam.runPlugins.mockResolvedValue({ kind: 'refused' });
    expect(await main(['plugins', 'off', 'x@y'])).toBe(1);
    expect(optionsOf(seam.runPlugins)).toMatchObject({ action: 'off', plugin: 'x@y', yes: false });
  });

  it('projects passes its words through', async () => {
    seam.runProjects.mockResolvedValue({});
    expect(await main(['projects', 'hide', 'web', '--yes'])).toBe(0);
    expect(optionsOf(seam.runProjects)).toMatchObject({ action: 'hide', args: ['web'], yes: true });
  });

  it('knowledge --clear-cache reports to stdout, or to stderr with exit 1 on an error', async () => {
    seam.clearKnowledgeCache.mockResolvedValue({ kind: 'cleared', count: 2 });
    expect(await main(['knowledge', '--clear-cache'])).toBe(0);
    expect(out).not.toBe('');
    seam.clearKnowledgeCache.mockResolvedValue({ kind: 'error', message: 'EACCES' });
    expect(await main(['knowledge', '--clear-cache'])).toBe(1);
    expect(err).not.toBe('');
  });

  it('knowledge --send that failed exits 1', async () => {
    seam.runKnowledge.mockResolvedValue({ sent: { kind: 'failed', message: 'down' }, snapshot: { repos: [] } });
    expect(await main(['knowledge', '--send'])).toBe(1);
    expect(optionsOf(seam.runKnowledge)).toMatchObject({ send: true });
  });

  it('on and off pass their scope flags', async () => {
    seam.runOff.mockResolvedValue({});
    seam.runOn.mockResolvedValue({});
    await main(['off', '--capture', '--global']);
    await main(['on', '--receipt']);
    expect(optionsOf(seam.runOff)).toMatchObject({ captureOnly: true, receiptOnly: false, global: true });
    expect(optionsOf(seam.runOn)).toMatchObject({ receiptOnly: true, global: false });
  });

  it('check reads the command after -- untouched', async () => {
    seam.runCheck.mockResolvedValue({});
    await main(['check', '--', 'git', 'push', '--force']);
    expect(optionsOf(seam.runCheck)).toMatchObject({ command: 'git push --force' });
  });

  it('guardrail takes only test, and bounds --days', async () => {
    expect(await main(['guardrail', 'run'])).toBe(1);
    expect(err).toContain('harbor guardrail test');
    seam.runGuardrailTest.mockResolvedValue({ unknownRule: null });
    expect(await main(['guardrail', 'test', 'no-force', '--days', '9999', '--share'])).toBe(0);
    expect(optionsOf(seam.runGuardrailTest)).toMatchObject({ rule: 'no-force', days: 365, share: true });
    seam.runGuardrailTest.mockReset();
    seam.runGuardrailTest.mockResolvedValue({ unknownRule: 'zzz' });
    expect(await main(['guardrail', 'test', '--days', 'abc'])).toBe(1);
    expect(optionsOf(seam.runGuardrailTest)).toMatchObject({ days: 30 });
  });

  it('allow-once and dispute pass their words', async () => {
    seam.runAllowOnce.mockReturnValue({});
    seam.runDispute.mockResolvedValue({});
    await main(['allow-once', 'ABC123', '--because', 'needed']);
    await main(['dispute', 'g1', 'this', 'is', 'wrong']);
    expect(optionsOf(seam.runAllowOnce)).toEqual({ code: 'ABC123', because: 'needed' });
    expect(optionsOf(seam.runDispute)).toMatchObject({ target: 'g1', reason: 'this is wrong' });
  });

  it('status and doctor exit 1 on a failed check; doctor carries its report link into --json', async () => {
    seam.runStatus.mockResolvedValue([{ label: 'Hooks', state: 'fail', detail: 'missing' }]);
    expect(await main(['status'])).toBe(1);
    expect(out).toContain('Hooks');
    seam.runDoctor.mockResolvedValue({ checks: [{ label: 'Hooks', state: 'ok', detail: 'wired' }], metrics: { x: 1 } });
    seam.doctorIssueUrl.mockResolvedValue('https://issue');
    out = '';
    expect(await main(['doctor', '--json', '--offline', '--days', '14'])).toBe(0);
    expect(optionsOf(seam.runDoctor)).toMatchObject({ offline: true, windowDays: 14 });
    expect(JSON.parse(out)).toMatchObject({ metrics: { x: 1 }, reportUrl: 'https://issue' });
  });

  it('daily exits 1 when one arm failed', async () => {
    const ok = { kind: 'ok' };
    seam.runDaily.mockResolvedValue({ credential: ok, report: ok, release: ok, repos: [{ outcome: { kind: 'failed' } }] });
    expect(await main(['daily'])).toBe(1);
  });

  it('uninstall --purge exits 1 when the Harbor folder could not be removed', async () => {
    seam.runUninstall.mockResolvedValue({ agents: [], harborHome: { existed: true, removed: false } });
    expect(await main(['uninstall', '--purge'])).toBe(1);
    expect(optionsOf(seam.runUninstall)).toEqual({ purge: true });
  });

  it('logout exits 1 while a credential is left behind', async () => {
    seam.runLogout.mockResolvedValue({ failures: ['codex'] });
    expect(await main(['logout'])).toBe(1);
  });

  it('restore passes --file, --at and --all, and exits 1 when nothing was restored', async () => {
    seam.runRestore.mockResolvedValue({ action: 'restore', outcome: 'refused' });
    expect(await main(['restore', 'abcd', '--file=/x.md', '--at=2026-01-01', '--all'])).toBe(1);
    expect(optionsOf(seam.runRestore)).toMatchObject({ args: ['abcd'], file: '/x.md', at: '2026-01-01', all: true });
  });

  it('context --agent needs a name, and runs the one-agent count with one', async () => {
    expect(await main(['context', '--agent'])).toBe(1);
    expect(err).toContain('harbor context --agent <claude|codex|cursor|copilot|gemini|opencode>');
    seam.runAgentContext.mockResolvedValue({});
    expect(await main(['context', '--agent', 'codex', '--project', 'web'])).toBe(0);
    expect(optionsOf(seam.runAgentContext)).toMatchObject({ agent: 'codex', project: 'web' });
    seam.runContext.mockResolvedValue({});
    expect(await main(['context', '--verbose'])).toBe(0);
    expect(optionsOf(seam.runContext)).toMatchObject({ verbose: true });
  });

  it('scan always exits 0', async () => {
    seam.runScan.mockResolvedValue({});
    expect(await main(['scan'])).toBe(0);
    expect(out).toBe('rendered by scan\n');
  });

  it('bind reads the bare Space and the import-rules flags', async () => {
    seam.runBind.mockResolvedValue({});
    await main(['bind', 'Shop', '--no-import-rules']);
    expect(optionsOf(seam.runBind)).toMatchObject({ space: 'Shop', importRules: false, interactive: false });
    seam.runBind.mockReset();
    seam.runBind.mockResolvedValue({});
    await main(['bind', '--import-rules']);
    expect(optionsOf(seam.runBind)).toMatchObject({ space: undefined, importRules: true });
  });

  it('login says whether it reused the sign-in', async () => {
    seam.loginToHarbor.mockResolvedValue({ auth: { workspaceName: 'Acme' }, reused: true });
    expect(await main(['login', '--workspace', 'w1'])).toBe(0);
    expect(out).toBe('Already signed in to "Acme".\n');
    expect(seam.loginToHarbor.mock.calls[0]![1]).toEqual({ local: false, workspaceId: 'w1' });
    seam.loginToHarbor.mockResolvedValue({ auth: { workspaceName: 'Acme' }, reused: false });
    out = '';
    await main(['login']);
    expect(out).toBe('Signed in to "Acme".\n');
  });

  it('telemetry defaults to status', async () => {
    seam.runTelemetry.mockResolvedValue({});
    expect(await main(['telemetry'])).toBe(0);
    expect(optionsOf(seam.runTelemetry)).toMatchObject({ action: 'status' });
    expect(out).toBe('rendered by telemetry\n');
  });

  it('update exits 0 for a check', async () => {
    seam.runUpdate.mockResolvedValue({ kind: 'checked' });
    expect(await main(['update', '--check'])).toBe(0);
    expect(optionsOf(seam.runUpdate)).toEqual({ check: true });
  });
});

describe('checkedCommand', () => {
  it('drops harbor\'s own --json and --cwd when there is no --', () => {
    expect(checkedCommand(['check', 'rm', '-rf', 'x', '--json', '--cwd', '/r'], null)).toBe('rm -rf x');
    expect(checkedCommand(['check', '--cwd=/r', 'ls'], null)).toBe('ls');
  });
});

describe('reportError', () => {
  it('prints a known error as its message alone', async () => {
    await reportError(new NotARepoError('/x'), false);
    expect(err).not.toContain('at ');
    expect(err.trim().length).toBeGreaterThan(0);
  });

  it('prints the stack with --debug', async () => {
    const failure = new Error('boom');
    await reportError(failure, true);
    expect(err).toContain('Error: boom');
    expect(err).toContain('index-main.test');
  });

  it('turns a 401 into the sentence about which credential was refused', async () => {
    seam.refusedCredentialMessage.mockResolvedValue('Your sign-in was refused. Run harbor local.');
    await reportError(new ApiError('unauthorized', 'Please include a valid session token', 401), false);
    expect(err).toBe('Your sign-in was refused. Run harbor local.\n');
  });

  it('cleans escape codes out of an unknown error\'s message', async () => {
    await reportError(new Error('bad \u001b[31mred\u001b[0m name'), false);
    expect(err).not.toContain('\u001b');
    expect(err).toContain('bad');
  });
});
