// `harbor guardrails draft`, `draft "<words>"` and `from-rule <id>`: the Guardrails
// page's three AI doors in the terminal. The server is mocked at console-api.js;
// the saved matcher is named the way the page names one (guardrail-names.ts).

import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api.js';
import type { IntentDraft, KnowledgeRow, RuleGuardrailDraft } from '../console-api.js';
import { namedMatcher } from '../guardrail-names.js';

const ENDPOINTS = { apiUrl: 'http://localhost:4240/v1', mcpUrl: 'http://localhost:4241/mcp', webUrl: 'http://localhost:4240' };
const SESSION = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };

const seam = vi.hoisted(() => ({
  draftGuardrailSuggestions: vi.fn(),
  draftGuardrailIntent: vi.fn(),
  draftGuardrailFromRule: vi.fn(),
  createGuardrailFromDraft: vi.fn(),
  guardrailSuggestions: vi.fn(),
  listKnowledge: vi.fn(),
  ranAgainstRules: vi.fn(),
  guardrailDraftsAvailable: vi.fn(),
}));

vi.mock('../console-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../console-api.js')>()),
  signedInSession: vi.fn(async () => SESSION),
  draftGuardrailSuggestions: seam.draftGuardrailSuggestions,
  draftGuardrailIntent: seam.draftGuardrailIntent,
  draftGuardrailFromRule: seam.draftGuardrailFromRule,
  createGuardrailFromDraft: seam.createGuardrailFromDraft,
  guardrailSuggestions: seam.guardrailSuggestions,
  listKnowledge: seam.listKnowledge,
  guardrailDraftsAvailable: seam.guardrailDraftsAvailable,
}));
vi.mock('../knowledge/app-reads.js', () => ({ ranAgainstRules: seam.ranAgainstRules }));

beforeEach(() => {
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.guardrailSuggestions.mockResolvedValue({ suggestions: [], undrafted: 0 });
  seam.ranAgainstRules.mockResolvedValue([]);
  seam.guardrailDraftsAvailable.mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function guardrails(action: string, args: string[] = [], extra: { yes?: boolean; interactive?: boolean } = {}) {
  const { runGuardrails, renderGuardrails } = await import('../commands/guardrails.js');
  const shown: string[] = [];
  const result = await runGuardrails({
    endpoints: ENDPOINTS,
    action: action as Parameters<typeof runGuardrails>[0]['action'],
    args,
    interactive: extra.interactive ?? false,
    yes: extra.yes ?? false,
    show: (text) => shown.push(text),
  });
  return { result, out: renderGuardrails(result), shown: shown.join('\n') };
}

const PUSH = { program: 'git', argv: ['push'], flags: ['--force'] };

describe('harbor guardrails draft', () => {
  it('reads the rules a batch a pass, as the page does, then lists what it suggests', async () => {
    seam.draftGuardrailSuggestions
      .mockResolvedValueOnce({ drafted: 10, remaining: 4 })
      .mockResolvedValueOnce({ drafted: 4, remaining: 0 });
    seam.guardrailSuggestions.mockResolvedValue({
      suggestions: [{ key: 'rule:push', command: 'git push --force', title: 't', severity: 'risky', sources: [{ kind: 'rule', body: 'Never force push' }], fromWorkspace: true }],
      undrafted: 0,
    });
    const { out } = await guardrails('draft');
    expect(seam.draftGuardrailSuggestions).toHaveBeenCalledTimes(2);
    expect(out).toContain('Read 14 rules for a command to stop.');
    expect(out).toContain('rule:push');
  });

  it('stops when a pass reads nothing, and says how many are left', async () => {
    seam.draftGuardrailSuggestions.mockResolvedValue({ drafted: 0, remaining: 3 });
    const { out } = await guardrails('draft');
    expect(seam.draftGuardrailSuggestions).toHaveBeenCalledTimes(1);
    expect(out).toContain('3 still to read');
  });

  it('says to add a key when this Harbor has none', async () => {
    seam.guardrailDraftsAvailable.mockResolvedValue(false);
    await expect(guardrails('draft')).rejects.toThrow('harbor local keys');
    await expect(guardrails('draft', ['never force push to main'])).rejects.toThrow('harbor local keys');
    expect(seam.draftGuardrailSuggestions).not.toHaveBeenCalled();
    expect(seam.draftGuardrailIntent).not.toHaveBeenCalled();
  });

  it('says to update when the app is older than the route', async () => {
    seam.draftGuardrailSuggestions.mockRejectedValue(new ApiError('not_found', 'gone', 404));
    await expect(guardrails('draft')).rejects.toThrow('harbor update');
  });

  // Each pass is a paid call to the person's AI key.
  it('asks before reading rules; with no terminal and no --yes it reads nothing', async () => {
    seam.guardrailSuggestions.mockResolvedValue({ suggestions: [], undrafted: 14 });
    seam.draftGuardrailSuggestions.mockResolvedValue({ drafted: 14, remaining: 0 });
    await expect(guardrails('draft')).rejects.toThrow(
      'Nothing was read: 14 rules to read, each pass a call to your AI key, and there is no terminal to ask in. To go ahead: harbor guardrails draft --yes'
    );
    expect(seam.draftGuardrailSuggestions).not.toHaveBeenCalled();
  });

  it('--yes reads without asking', async () => {
    seam.guardrailSuggestions.mockResolvedValue({ suggestions: [], undrafted: 14 });
    seam.draftGuardrailSuggestions.mockResolvedValue({ drafted: 14, remaining: 0 });
    const { out } = await guardrails('draft', [], { yes: true });
    expect(seam.draftGuardrailSuggestions).toHaveBeenCalledTimes(1);
    expect(out).toContain('Read 14 rules for a command to stop.');
  });

  it('a no at the question reads nothing', async () => {
    seam.guardrailSuggestions.mockResolvedValue({ suggestions: [], undrafted: 3 });
    const { runGuardrails, renderGuardrails } = await import('../commands/guardrails.js');
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    setTimeout(() => input.write('n\n'), 5);
    const result = await runGuardrails({
      endpoints: ENDPOINTS,
      action: 'draft',
      args: [],
      interactive: true,
      yes: false,
      io: { input, output, terminal: false },
    });
    expect(renderGuardrails(result)).toBe('Nothing was read.');
    expect(seam.draftGuardrailSuggestions).not.toHaveBeenCalled();
  });
});

describe('harbor guardrails draft "<words>"', () => {
  const draft: IntentDraft = {
    outcome: 'rules',
    rules: [{ kind: 'command', matcher: PUSH, title: 'No force pushes', reason: 'r', wouldStop: ['git push --force origin main'] }],
    wouldPass: ['git push'],
    leftToTheRule: null,
    questions: [],
  };

  it('shows the draft, and with no terminal and no --yes saves nothing', async () => {
    seam.draftGuardrailIntent.mockResolvedValue(draft);
    await expect(guardrails('draft', ['never', 'force', 'push', 'to', 'main'])).rejects.toThrow(
      'Nothing was saved: there is no terminal to ask in. To save the draft: harbor guardrails draft "never force push to main" --yes'
    );
    expect(seam.createGuardrailFromDraft).not.toHaveBeenCalled();
  });

  it('with --yes saves each rule watching, its matcher named as the page names it', async () => {
    seam.draftGuardrailIntent.mockResolvedValue(draft);
    seam.createGuardrailFromDraft.mockResolvedValue({ id: 'g_00000push01', title: 'No force pushes', mode: 'OBSERVE', spaceId: null, matcher: { id: 'x' } });
    const { out, shown } = await guardrails('draft', ['never force push to main'], { yes: true });
    expect(shown).toContain('1. No force pushes');
    expect(shown).toContain('catches git push --force');
    expect(seam.createGuardrailFromDraft).toHaveBeenCalledWith(SESSION, { matcher: namedMatcher(PUSH), title: 'No force pushes' });
    expect(out).toContain('Saved 1 guardrail, watching only: push01 "No force pushes".');
    expect(out).toContain('harbor guardrails mode push01 block');
  });

  it('says when no pattern can catch it, and offers a rule instead', async () => {
    seam.draftGuardrailIntent.mockResolvedValue({ ...draft, rules: [], leftToTheRule: 'It is about judgement.' });
    const { out } = await guardrails('draft', ['be careful with prod data'], { yes: true });
    expect(out).toContain('No guardrail can catch that as a pattern. It is about judgement.');
    expect(out).toContain('harbor rules add "be careful with prod data"');
  });

  it('refuses a sentence too short to draft from', async () => {
    await expect(guardrails('draft', ['no'])).rejects.toThrow('Say what agents must never do');
  });
});

describe('harbor guardrails from-rule <id>', () => {
  const RULE: KnowledgeRow = { id: 'cmh00000000000rule01', kind: 'rule', text: 'Never run `git push --force`.', status: 'ACTIVE', spaceId: null, scopeLevel: 'WORKSPACE', createdAt: '2026-12-01T00:00:00.000Z' };

  it('drafts from the rule, asks, and saves it linked to the rule', async () => {
    seam.listKnowledge.mockResolvedValue([RULE]);
    const answer: RuleGuardrailDraft = { outcome: 'matcher', conventionId: RULE.id, matcher: PUSH, title: 'No force pushes', reason: null };
    seam.draftGuardrailFromRule.mockResolvedValue(answer);
    seam.createGuardrailFromDraft.mockResolvedValue({ id: 'g_00000push01', title: 'No force pushes', mode: 'OBSERVE', spaceId: null, matcher: { id: 'x' } });
    const { out, shown } = await guardrails('from-rule', ['rule01'], { yes: true });
    expect(seam.draftGuardrailFromRule).toHaveBeenCalledWith(SESSION, RULE.id);
    expect(shown).toContain('Rule: Never run `git push --force`.');
    expect(seam.createGuardrailFromDraft).toHaveBeenCalledWith(SESSION, { matcher: namedMatcher(PUSH), title: 'No force pushes', conventionId: RULE.id });
    expect(out).toContain('Saved 1 guardrail');
  });

  it('says why when the rule names no command', async () => {
    seam.listKnowledge.mockResolvedValue([RULE]);
    seam.draftGuardrailFromRule.mockResolvedValue({ outcome: 'unbindable', conventionId: RULE.id, matcher: null, title: '', reason: 'It names no command.' });
    const { out } = await guardrails('from-rule', ['rule01'], { yes: true });
    expect(out).toBe('No guardrail for this rule: It names no command.');
    expect(seam.createGuardrailFromDraft).not.toHaveBeenCalled();
  });
});

describe('namedMatcher', () => {
  it('names a command rule by its predicate, and keeps only its own kind\'s fields', () => {
    expect(namedMatcher({ program: 'git', argv: ['push'], pathGlob: undefined })).toEqual({ id: 'git-push', program: 'git', argv: ['push'] });
    const forced = namedMatcher(PUSH);
    expect(forced.id).toMatch(/^git-push-[0-9a-z]{7}$/);
    expect(namedMatcher({ pathGlob: ['.env*'], tool: 'Write' })).toMatchObject({ tool: 'Write', pathGlob: ['.env*'] });
    expect(namedMatcher({ mcpTool: 'execute_sql', writesSql: true })).toMatchObject({ mcpTool: 'execute_sql', writesSql: true });
  });
});
