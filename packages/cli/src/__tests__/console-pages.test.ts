// `harbor howtos`, `harbor guardrails`, `harbor handoffs` and `harbor home`:
// the web app's How-tos, Guardrails, Handoffs and Home pages in the terminal.
// The server is mocked at console-api.js and api.js, as console-commands.test.ts
// does for review, rules and spaces.

import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Guardrail, Handoff, HowToDetail, HowToSummary } from '../console-api.js';

const ENDPOINTS = {
  apiUrl: 'http://localhost:4100/v1',
  mcpUrl: 'http://localhost:4101/mcp',
  webUrl: 'http://localhost:4173',
};
const GENERAL = { id: 'p_general', name: 'General' };
const SHOP = { id: 'p_shop', name: 'Shop' };
const SESSION = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };
const NOW = Date.parse('2026-11-23T12:00:00.000Z');

const seam = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  listHowTos: vi.fn(),
  getHowTo: vi.fn(),
  archiveHowTo: vi.fn(),
  revertHowTo: vi.fn(),
  countHeldHowToEdits: vi.fn(),
  listGuardrails: vi.fn(),
  setGuardrailMode: vi.fn(),
  deleteGuardrail: vi.fn(),
  guardrailCatches: vi.fn(),
  listHandoffs: vi.fn(),
  withdrawHandoff: vi.fn(),
  listReviewItems: vi.fn(),
  getImpact: vi.fn(),
  getBrainSettings: vi.fn(),
  saveBrainSettings: vi.fn(),
  previewRetire: vi.fn(),
  getCharBudget: vi.fn(),
  setCharBudget: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listSpaces: seam.listSpaces,
}));
vi.mock('../console-api.js', async (importOriginal) => {
  const { listSpaces: _unused, ...rest } = seam;
  return {
    ...(await importOriginal<typeof import('../console-api.js')>()),
    signedInSession: vi.fn(async () => SESSION),
    ...rest,
  };
});

/** A terminal the test types into, one answer per question printed. */
function terminal(...answers: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk: Buffer) => {
    printed += chunk.toString('utf8');
    if (/(?:> |: |\] )$/.test(printed) && answers.length > 0) input.write(`${answers.shift()}\r`);
  });
  return { io: { input, output, terminal: true }, printed: () => printed };
}

beforeEach(() => {
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.listSpaces.mockResolvedValue([GENERAL, SHOP]);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ─── how-tos ─────────────────────────────────────────────────────────

const howTo = (id: string, title: string, extra: Partial<HowToSummary> = {}): HowToSummary => ({
  id,
  title,
  whenToUse: 'When releasing',
  spaceId: SHOP.id,
  status: 'ACTIVE',
  version: 3,
  openCount: 12,
  heldCount: 0,
  updatedAt: '2026-11-20T10:00:00.000Z',
  ...extra,
});
const RELEASE = howTo('cmh0000000000hhhh11', 'Release the CLI');
const DEPLOY = howTo('cmh0000000000dddd22', 'Deploy the backend', {
  spaceId: null,
  heldCount: 1,
  updatedAt: '2026-11-22T10:00:00.000Z',
});

describe('harbor howtos', () => {
  const howtos = async (
    action: 'list' | 'show' | 'revert' | 'archive',
    args: string[] = [],
    extra: { interactive?: boolean; yes?: boolean; io?: unknown } = {}
  ) => {
    const { runHowTos, renderHowTos } = await import('../commands/howtos.js');
    const result = await runHowTos({
      endpoints: ENDPOINTS,
      action,
      args,
      interactive: extra.interactive ?? false,
      yes: extra.yes ?? false,
      ...(extra.io ? { io: extra.io as never } : {}),
    });
    return { result, out: renderHowTos(result) };
  };

  it('lists them newest change first, with Space, version and held edits', async () => {
    seam.listHowTos.mockResolvedValue([RELEASE, DEPLOY]);
    const { out } = await howtos('list');

    expect(out).toContain('2 how-tos.');
    expect(out.indexOf('dddd22')).toBeLessThan(out.indexOf('hhhh11'));
    expect(out).toContain('dddd22  all Spaces  v3   Deploy the backend  (1 edit waiting)');
    expect(out).toContain('hhhh11  Shop        v3   Release the CLI');
  });

  it('shows one with its body and versions', async () => {
    seam.listHowTos.mockResolvedValue([RELEASE]);
    const detail: HowToDetail = {
      ...RELEASE,
      body: '1. Build\n2. Pack',
      revisions: [
        { version: 3, status: 'LIVE', authorKind: 'PERSON', author: { name: 'Dana' }, revertOf: 1, createdAt: '2026-11-20T10:00:00.000Z' },
        { version: 2, status: 'REJECTED', authorKind: 'AGENT', author: null, revertOf: null, createdAt: '2026-11-19T10:00:00.000Z' },
      ],
    };
    seam.getHowTo.mockResolvedValue(detail);
    const { out } = await howtos('show', ['hhhh11']);

    expect(seam.getHowTo.mock.calls[0]![1]).toBe(RELEASE.id);
    expect(out).toContain('Release the CLI');
    expect(out).toContain('1. Build\n2. Pack');
    expect(out).toMatch(/v3 .* by Dana {2}\(live, puts back v1\)/);
    expect(out).toMatch(/v2 .* by an agent {2}\(rejected\)/);
    expect(out).toContain('harbor howtos revert hhhh11 <version>');
  });

  it('reverts to the version typed, with or without a v', async () => {
    seam.listHowTos.mockResolvedValue([RELEASE]);
    seam.revertHowTo.mockResolvedValue({ ...RELEASE, version: 4 });
    const { out } = await howtos('revert', ['hhhh11', 'v2']);

    expect(seam.revertHowTo.mock.calls[0]!.slice(1)).toEqual([RELEASE.id, 2]);
    expect(out).toContain('Put version 2 of "Release the CLI" back, as version 4.');
    await expect(howtos('revert', ['hhhh11', 'latest'])).rejects.toThrow('harbor howtos revert <id> <version>');
  });

  it('archives only after a yes, and needs --yes with no terminal', async () => {
    seam.listHowTos.mockResolvedValue([RELEASE]);
    const no = terminal('');
    expect((await howtos('archive', ['hhhh11'], { interactive: true, io: no.io })).out).toBe('Kept "Release the CLI".');
    expect(no.printed()).toContain('no command to bring it back');
    expect(seam.archiveHowTo).not.toHaveBeenCalled();

    await expect(howtos('archive', ['hhhh11'])).rejects.toThrow('harbor howtos archive hhhh11 --yes');
    expect(seam.archiveHowTo).not.toHaveBeenCalled();

    const yes = terminal('y');
    expect((await howtos('archive', ['hhhh11'], { interactive: true, io: yes.io })).out).toContain('Archived "Release the CLI".');
    expect(seam.archiveHowTo).toHaveBeenCalledTimes(1);
  });
});

// ─── guardrails ──────────────────────────────────────────────────────

const guard = (id: string, title: string, mode: Guardrail['mode'], key: string): Guardrail => ({
  id,
  title,
  mode,
  spaceId: null,
  matcher: { id: key },
});
const FORCE = guard('cmh0000000000ffff11', 'No force push', 'BLOCK', 'git-push-force');
const RMRF = guard('cmh0000000000rrrr22', 'No rm -rf in home', 'OBSERVE', 'rm-rf-home');

describe('harbor guardrails', () => {
  const guardrails = async (
    action: 'list' | 'mode' | 'rm',
    args: string[] = [],
    extra: { interactive?: boolean; yes?: boolean; io?: unknown } = {}
  ) => {
    const { runGuardrails, renderGuardrails } = await import('../commands/guardrails.js');
    const result = await runGuardrails({
      endpoints: ENDPOINTS,
      action,
      args,
      interactive: extra.interactive ?? false,
      yes: extra.yes ?? false,
      ...(extra.io ? { io: extra.io as never } : {}),
    });
    return { result, out: renderGuardrails(result) };
  };

  it('lists each with what it does and its catches, counted by matcher id', async () => {
    seam.listGuardrails.mockResolvedValue([FORCE, RMRF]);
    seam.guardrailCatches.mockResolvedValue(new Map([['git-push-force', 1234]]));
    const { out } = await guardrails('list');

    expect(seam.guardrailCatches.mock.calls[0]).toHaveLength(1);
    expect(out).toContain('2 guardrails: 1 blocks, 1 observes.');
    expect(out).toContain('ffff11  blocks    all Spaces  1,234 caught  No force push');
    expect(out).toContain('rrrr22  observes  all Spaces      0 caught  No rm -rf in home');
  });

  it('changes the mode, in any case, and refuses WARN and unknown words', async () => {
    seam.listGuardrails.mockResolvedValue([FORCE]);
    const { out } = await guardrails('mode', ['ffff11', 'Hold']);
    expect(seam.setGuardrailMode.mock.calls[0]!.slice(1)).toEqual([FORCE.id, 'HOLD']);
    expect(out).toContain('"No force push" now holds.');

    await expect(guardrails('mode', ['ffff11', 'warn'])).rejects.toThrow('observe|hold|block');
    await expect(guardrails('mode', ['ffff11'])).rejects.toThrow('observe|hold|block');
    expect(seam.setGuardrailMode).toHaveBeenCalledTimes(1);
  });

  it('deletes only after a yes, and offers observe instead', async () => {
    seam.listGuardrails.mockResolvedValue([FORCE]);
    const no = terminal('n');
    expect((await guardrails('rm', ['ffff11'], { interactive: true, io: no.io })).out).toBe('Kept "No force push".');
    expect(no.printed()).toContain('harbor guardrails mode ffff11 observe');
    expect(seam.deleteGuardrail).not.toHaveBeenCalled();

    expect((await guardrails('rm', ['ffff11'], { yes: true })).out).toBe('Deleted "No force push".');
    expect(seam.deleteGuardrail.mock.calls[0]![1]).toBe(FORCE.id);
  });
});

// ─── handoffs ────────────────────────────────────────────────────────

const handoff = (id: string, goal: string, extra: Partial<Handoff> = {}): Handoff => ({
  id,
  goal,
  repo: 'acme/shop',
  branch: 'main',
  vendor: 'claude',
  createdAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  offerUntil: new Date(Date.now() + 86_400_000).toISOString(),
  pickedAt: null,
  cancelledAt: null,
  from: { name: 'Dana' },
  to: null,
  ...extra,
});

describe('harbor handoffs', () => {
  const handoffs = async (action: 'list' | 'withdraw', args: string[] = [], toMe = false) => {
    const { runHandoffs, renderHandoffs } = await import('../commands/handoffs.js');
    const result = await runHandoffs({ endpoints: ENDPOINTS, action, args, toMe });
    return { result, out: renderHandoffs(result) };
  };

  it('reads the state off the dates, as the page does', async () => {
    const { handoffState } = await import('../commands/handoffs.js');
    const open = handoff('a', 'x');
    expect(handoffState(open)).toBe('open');
    expect(handoffState({ ...open, pickedAt: '2026-11-23T00:00:00.000Z' })).toBe('picked up');
    expect(handoffState({ ...open, cancelledAt: '2026-11-23T00:00:00.000Z', pickedAt: '2026-11-23T00:00:00.000Z' })).toBe('withdrawn');
    expect(handoffState({ ...open, offerUntil: '2026-11-01T00:00:00.000Z' })).toBe('expired');
  });

  it('lists mine by default and the ones left for me with --to-me', async () => {
    seam.listHandoffs.mockResolvedValue([handoff('cmh0000000000aaaa11', 'Finish the SEO page')]);
    const { out } = await handoffs('list');
    expect(seam.listHandoffs.mock.calls[0]![1]).toBe('mine');
    expect(out).toContain('1 handoff you left, 1 open.');
    expect(out).toMatch(/aaaa11 {2}open {2}3 h ago .*Finish the SEO page {2}\(acme\/shop @ main, to anyone\)/);
    expect(out).toContain('harbor handoffs withdraw <id>');

    await handoffs('list', [], true);
    expect(seam.listHandoffs.mock.calls[1]![1]).toBe('to-me');
  });

  it('withdraws an open one and refuses one already picked up', async () => {
    seam.listHandoffs.mockResolvedValue([
      handoff('cmh0000000000aaaa11', 'Open one'),
      handoff('cmh0000000000bbbb22', 'Taken one', { pickedAt: '2026-11-23T00:00:00.000Z' }),
    ]);
    expect((await handoffs('withdraw', ['aaaa11'])).out).toBe('Withdrew "Open one". No session will pick it up.');
    expect(seam.withdrawHandoff.mock.calls[0]![1]).toBe('cmh0000000000aaaa11');

    await expect(handoffs('withdraw', ['bbbb22'])).rejects.toThrow('already picked up');
    expect(seam.withdrawHandoff).toHaveBeenCalledTimes(1);
  });
});

// ─── home ────────────────────────────────────────────────────────────

describe('harbor home', () => {
  it('adds proposals and held how-to edits, and sums catches since the window began', async () => {
    seam.listReviewItems.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    seam.countHeldHowToEdits.mockResolvedValue(1);
    seam.getImpact.mockResolvedValue({
      windowDays: 7,
      features: { rules: 1204 },
      metrics: {
        sessionsHelped: { value: 40, previous: 30 },
        delivered: { value: 310, previous: 200 },
        reused: { value: 22, previous: 10 },
      },
    });
    seam.guardrailCatches.mockResolvedValue(new Map([['a', 3], ['b', 4]]));
    const { runHome, renderHome } = await import('../commands/home.js');
    const result = await runHome({ endpoints: ENDPOINTS, days: 7 }, NOW);

    expect(seam.getImpact.mock.calls[0]![1]).toBe(7);
    expect((seam.guardrailCatches.mock.calls[0]![1] as Date).toISOString()).toBe('2026-11-16T12:00:00.000Z');
    const out = renderHome(result);
    expect(out).toContain('Harbor, last 7 days');
    expect(out).toMatch(/Waiting for you +3 {3}harbor review/);
    expect(out).toMatch(/Rules agents get +1,204 {3}harbor rules/);
    expect(out).toMatch(/Guardrail catches +7 {3}harbor guardrails/);
  });
});

// ─── settings ────────────────────────────────────────────────────────

describe('harbor settings', () => {
  const BRAIN = {
    kgAutoMode: 'hybrid' as const,
    reviewPolicy: 'high_risk' as const,
    learnFromCorrections: true,
    unusedRuleRetireDays: null,
    unusedRuleRetireExemptKinds: [],
  };
  const BUDGET = { budget: null, effectiveBudget: 4000, min: 500, max: 8000, default: 4000 };
  const settings = async (name?: string, value?: string, extra: { interactive?: boolean; yes?: boolean; io?: unknown } = {}) => {
    const { runSettings, renderSettings } = await import('../commands/settings.js');
    const result = await runSettings({
      endpoints: ENDPOINTS,
      ...(name === undefined ? {} : { name }),
      ...(value === undefined ? {} : { value }),
      interactive: extra.interactive ?? false,
      yes: extra.yes ?? false,
      ...(extra.io ? { io: extra.io as never } : {}),
    });
    return { result, out: renderSettings(result) };
  };
  beforeEach(() => {
    seam.getBrainSettings.mockResolvedValue(BRAIN);
    seam.getCharBudget.mockResolvedValue(BUDGET);
  });

  it('lists every setting with its value, reading manual off reviewPolicy all as the page does', async () => {
    const { out } = await settings();
    expect(out).toMatch(/capture +hybrid +rules, gotchas, patterns and memories go live on their own/);
    expect(out).toMatch(/corrections +on/);
    expect(out).toMatch(/retire +never/);
    expect(out).toMatch(/keep +none/);
    expect(out).toMatch(/budget +4,000 +characters of knowledge per lookup \(the default\)/);

    seam.getBrainSettings.mockResolvedValue({ ...BRAIN, reviewPolicy: 'all' });
    expect((await settings()).out).toMatch(/capture +manual/);
  });

  it('answers a wrong setting name with the usage before reading any sign-in', async () => {
    const consoleApi = await import('../console-api.js');
    const signIn = vi.mocked(consoleApi.signedInSession);
    signIn.mockClear();
    await expect(settings('colour', 'blue')).rejects.toThrow('harbor settings capture manual|hybrid|auto');
    await expect(settings('capture')).rejects.toThrow('harbor settings budget');
    expect(signIn).not.toHaveBeenCalled();
  });

  it('saves the capture mode with reviewPolicy high_risk, as the page does', async () => {
    const { out } = await settings('capture', 'Manual');
    expect(seam.saveBrainSettings.mock.calls[0]![1]).toEqual({ kgAutoMode: 'manual', reviewPolicy: 'high_risk' });
    expect(out).toBe('Capture is manual now: everything waits for review.');
    await expect(settings('capture', 'sometimes')).rejects.toThrow('harbor settings capture manual|hybrid|auto');
  });

  it('turns corrections off and on, and keeps kinds by their words', async () => {
    await settings('corrections', 'off');
    expect(seam.saveBrainSettings.mock.calls[0]![1]).toEqual({ learnFromCorrections: false });
    await settings('keep', 'rules, memory');
    expect(seam.saveBrainSettings.mock.calls[1]![1]).toEqual({ unusedRuleRetireExemptKinds: ['CONVENTION', 'FACT'] });
    await expect(settings('keep', 'skills')).rejects.toThrow('harbor settings keep');
  });

  it('says what turning retire on would archive, and asks first', async () => {
    seam.previewRetire.mockResolvedValue({ measured: true, availableFrom: null, eligibleCount: 12, perRunCap: 50, activeRules: 200 });
    const no = terminal('');
    const kept = await settings('retire', '90', { interactive: true, io: no.io });
    expect(no.printed()).toContain('12 rules of 200 went unused for 90 days and would be archived next Sunday.');
    expect(kept.out).toBe('Left it at never.');
    expect(seam.saveBrainSettings).not.toHaveBeenCalled();

    await expect(settings('retire', '90')).rejects.toThrow('harbor settings retire 90 --yes');
    await settings('retire', '90', { yes: true });
    expect(seam.saveBrainSettings.mock.calls[0]![1]).toEqual({ unusedRuleRetireDays: 90 });
  });

  it('does not ask when the window only grows, or goes back to never', async () => {
    seam.getBrainSettings.mockResolvedValue({ ...BRAIN, unusedRuleRetireDays: 60 });
    await settings('retire', '180');
    await settings('retire', 'never');
    expect(seam.previewRetire).not.toHaveBeenCalled();
    expect(seam.saveBrainSettings.mock.calls.map((c) => c[1])).toEqual([{ unusedRuleRetireDays: 180 }, { unusedRuleRetireDays: null }]);
    await expect(settings('retire', '45')).rejects.toThrow('60|90|180|never');
  });

  it('sets the budget in range, or back to the default', async () => {
    expect((await settings('budget', '6000')).out).toBe('Each lookup now sends up to 6,000 characters of knowledge.');
    await settings('budget', 'default');
    expect(seam.setCharBudget.mock.calls.map((c) => c[1])).toEqual([6000, null]);
    await expect(settings('budget', '9000')).rejects.toThrow('500-8000');
  });

  it('prints the usage for help or an unknown name', async () => {
    await expect(settings('help')).rejects.toThrow('harbor settings corrections on|off');
    await expect(settings('colour', 'blue')).rejects.toThrow('harbor settings budget');
  });
});
