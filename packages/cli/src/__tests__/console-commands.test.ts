// `harbor review`, `harbor rules` and `harbor spaces`: the web app's Review,
// Knowledge and Spaces pages in the terminal. The server is mocked at the seams
// the commands import (console-api.js, api.js); the terminal is a PassThrough
// the test types into, answering each question as it is printed.

import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KnowledgeRow, ReviewItem } from '../console-api.js';

const ENDPOINTS = {
  apiUrl: 'http://localhost:4100/v1',
  mcpUrl: 'http://localhost:4101/mcp',
  webUrl: 'http://localhost:4173',
};
const GENERAL = { id: 'p_general', name: 'General' };
const SHOP = { id: 'p_shop', name: 'Shop' };
const SESSION = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };

const seam = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  createSpace: vi.fn(),
  listRepoBindings: vi.fn(),
  listReviewItems: vi.fn(),
  approveReviewItem: vi.fn(),
  approveReviewItems: vi.fn(),
  dismissReviewItem: vi.fn(),
  listKnowledge: vi.fn(),
  addRule: vi.fn(),
  editKnowledge: vi.fn(),
  setKnowledgeStatus: vi.fn(),
  renameSpace: vi.fn(),
  deleteSpace: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listSpaces: seam.listSpaces,
  createSpace: seam.createSpace,
  listRepoBindings: seam.listRepoBindings,
}));
vi.mock('../console-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../console-api.js')>()),
  signedInSession: vi.fn(async () => SESSION),
  listReviewItems: seam.listReviewItems,
  approveReviewItem: seam.approveReviewItem,
  approveReviewItems: seam.approveReviewItems,
  dismissReviewItem: seam.dismissReviewItem,
  listKnowledge: seam.listKnowledge,
  addRule: seam.addRule,
  editKnowledge: seam.editKnowledge,
  setKnowledgeStatus: seam.setKnowledgeStatus,
  renameSpace: seam.renameSpace,
  deleteSpace: seam.deleteSpace,
}));

const item = (id: string, body: string, spaceId: string | null = SHOP.id): ReviewItem => ({
  id,
  type: 'CONVENTION',
  body,
  spaceId,
  sourceType: 'CHAT',
  createdAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  fact: null,
});
const PNPM = item('cmh000000000000aaaa11', 'Use pnpm, never npm, in this repo.');
const PORT = item('cmh000000000000bbbb22', 'The API runs on port 4100 locally.', null);

const rule = (id: string, text: string, spaceId: string | null = null): KnowledgeRow => ({
  id,
  kind: 'rule',
  text,
  status: 'ACTIVE',
  spaceId,
  scopeLevel: spaceId ? 'PROJECT' : 'WORKSPACE',
  createdAt: '2026-11-20T10:00:00.000Z',
});

/** A terminal the test types into, one answer per question printed. */
function terminal(...answers: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk: Buffer) => {
    printed += chunk.toString('utf8');
    if (/(?:> |: )$/.test(printed) && answers.length > 0) input.write(`${answers.shift()}\r`);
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

describe('harbor review', () => {
  const review = async (opts: { action: 'walk' | 'list' | 'approve' | 'dismiss'; ids?: string[]; all?: boolean; io?: unknown }) => {
    const { runReview, renderReview } = await import('../commands/review.js');
    const result = await runReview({
      endpoints: ENDPOINTS,
      action: opts.action,
      ids: opts.ids ?? [],
      all: opts.all ?? false,
      ...(opts.io ? { io: opts.io as never } : {}),
    });
    return { result, out: renderReview(result) };
  };

  it('lists what waits, with the id to type back and its Space', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM, PORT]);
    const { out } = await review({ action: 'list' });

    expect(out).toContain('2 items waiting for review.');
    expect(out).toContain('aaaa11  Rule  Shop        Use pnpm, never npm, in this repo.');
    expect(out).toContain('bbbb22  Rule  all Spaces  The API runs on port 4100 locally.');
    expect(out).toContain('harbor review approve <id>');
  });

  it('prints 30 of a long queue and points at the walk for the rest', async () => {
    seam.listReviewItems.mockResolvedValue(
      Array.from({ length: 2500 }, (_, n) => item(`cmh0000000000${String(n).padStart(7, '0')}`, `Proposal ${n}.`))
    );
    const { out } = await review({ action: 'list' });

    expect(out).toContain('2,500 items waiting for review.');
    expect(out).not.toContain('Proposal 30.');
    expect(out).toContain('... and 2,470 more. Work through them: harbor review, or see every one: --all');
  });

  it('says so when nothing waits', async () => {
    seam.listReviewItems.mockResolvedValue([]);
    expect((await review({ action: 'walk' })).out).toBe('Nothing is waiting for review.');
  });

  it('walks one at a time: approve, edit, dismiss, and each is sent as it is answered', async () => {
    const third = item('cmh000000000000cccc33', 'Run the tests before a push.');
    seam.listReviewItems.mockResolvedValue([PNPM, PORT, third]);
    const t = terminal('a', 'e', 'Port 4100, locally only.', 'd');

    const { result, out } = await review({ action: 'walk', io: t.io });

    expect(t.printed()).toContain('[1/3] Rule  ·  Space "Shop"  ·  from a session, 2 h ago  ·  id aaaa11');
    expect(seam.approveReviewItem.mock.calls[0]![1]).toBe(PNPM);
    expect(seam.approveReviewItem.mock.calls[0]![2]).toBeUndefined();
    expect(seam.approveReviewItem.mock.calls[1]![2]).toBe('Port 4100, locally only.');
    expect(seam.dismissReviewItem.mock.calls[0]![1]).toBe(third.id);
    expect(result.waiting).toEqual([]);
    expect(out).toBe('Done: 2 approved, 1 dismissed.');
  });

  it('stops on q and keeps what was decided, the rest still waiting', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM, PORT]);
    const { out } = await review({ action: 'walk', io: terminal('a', 'q').io });

    expect(seam.approveReviewItem).toHaveBeenCalledTimes(1);
    expect(out).toBe('Done: 1 approved.\n1 item still waiting: harbor review');
  });

  it('keeps an item waiting when the server refuses it, and says why', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    seam.approveReviewItem.mockRejectedValue(new Error('Space was deleted'));
    const t = terminal('a');

    const { result, out } = await review({ action: 'walk', io: t.io });

    expect(t.printed()).toContain('Not sent: Space was deleted. It stays waiting.');
    expect(result.waiting.map((r) => r.id)).toEqual([PNPM.id]);
    expect(out).toContain('✗ aaaa11: Space was deleted');
  });

  it('re-asks on a key it does not know', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    const t = terminal('x', 's');
    const { out } = await review({ action: 'walk', io: t.io });

    expect(t.printed()).toContain('Type a, e, d, s or q.');
    expect(out).toContain('Done: 1 skipped.');
  });

  it('approves by id tail with no terminal, and reads the list again for what is left', async () => {
    seam.listReviewItems.mockResolvedValueOnce([PNPM, PORT]).mockResolvedValueOnce([PORT]);
    seam.approveReviewItems.mockResolvedValue({ approved: 1, failed: 0, firstError: null });

    const { out } = await review({ action: 'approve', ids: ['aaaa11'] });

    expect(seam.approveReviewItems.mock.calls[0]![1]).toEqual([PNPM.id]);
    expect(out).toBe('Done: 1 approved.\n1 item still waiting: harbor review');
  });

  it('approves everything with --all', async () => {
    seam.listReviewItems.mockResolvedValueOnce([PNPM, PORT]).mockResolvedValueOnce([]);
    seam.approveReviewItems.mockResolvedValue({ approved: 2, failed: 0, firstError: null });

    const { out } = await review({ action: 'approve', all: true });

    expect(seam.approveReviewItems.mock.calls[0]![1]).toEqual([PNPM.id, PORT.id]);
    expect(out).toBe('Done: 2 approved.');
  });

  it('names the command that lists ids when one is wrong', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    await expect(review({ action: 'dismiss', ids: ['zzzz99'] })).rejects.toThrow(
      'No item waiting for review with id "zzzz99". List them with: harbor review --list'
    );
    expect(seam.dismissReviewItem).not.toHaveBeenCalled();
  });
});

describe('harbor rules', () => {
  const rules = async (action: 'list' | 'search' | 'add' | 'edit' | 'rm' | 'restore', args: string[] = [], extra: { space?: string; archived?: boolean; all?: boolean } = {}) => {
    const { runRules, renderRules } = await import('../commands/rules.js');
    const result = await runRules({ endpoints: ENDPOINTS, action, args, archived: extra.archived ?? false, ...(extra.space ? { space: extra.space } : {}) });
    return { result, out: renderRules(result, { all: extra.all ?? false }) };
  };
  const PNPM_RULE = rule('cmh00000000000rrrr11', 'Use pnpm, never npm.', SHOP.id);
  const PATHSPEC = rule('cmh00000000000ssss22', 'Commit by pathspec.');

  it('lists rules and memories with their Space', async () => {
    seam.listKnowledge.mockResolvedValue([PNPM_RULE, { ...PATHSPEC, kind: 'memory' }]);
    const { out } = await rules('list');

    expect(seam.listKnowledge.mock.calls[0]![1]).toBe('ACTIVE');
    expect(out).toContain('1 rule and 1 memory live.');
    expect(out).toContain('rrrr11  Shop        Use pnpm, never npm.');
    expect(out).toContain('ssss22  all Spaces  (memory) Commit by pathspec.');
  });

  it('prints the newest 30 of 1,204, counts each Space, and says how to see the rest', async () => {
    const many = Array.from({ length: 1204 }, (_, n) =>
      rule(`cmh0000000000${String(n).padStart(7, '0')}`, `Rule number ${n}.`, n < 900 ? null : SHOP.id)
    );
    seam.listKnowledge.mockResolvedValue(many);
    const { result, out } = await rules('list');

    expect(result.rows).toHaveLength(1204);
    expect(out).toContain('1,204 rules live.  all Spaces 900, Shop 304.');
    expect(out).toContain('Newest 30 first.');
    expect(out).toContain('Rule number 29.');
    expect(out).not.toContain('Rule number 30.');
    expect(out).toContain('... and 1,174 more. Narrow it: harbor rules search <words>, or --space <Space>, or see every one: --all');

    const all = await rules('list', [], { all: true });
    expect(all.out).toContain('Rule number 1203.');
    expect(all.out).not.toContain('more.');
  });

  it('searches by every word typed, in any case', async () => {
    seam.listKnowledge.mockResolvedValue([PNPM_RULE, PATHSPEC]);
    const { result, out } = await rules('search', ['PNPM', 'never']);

    expect(result.rows.map((r) => r.id)).toEqual([PNPM_RULE.id]);
    expect(out).toContain('1 rule match "pnpm never".');
  });

  it('shows one Space with --space', async () => {
    seam.listKnowledge.mockResolvedValue([PNPM_RULE, PATHSPEC]);
    const { result } = await rules('list', [], { space: 'shop' });
    expect(result.rows.map((r) => r.id)).toEqual([PNPM_RULE.id]);
  });

  it('adds a rule into the Space named, live at once', async () => {
    seam.addRule.mockResolvedValue(rule('cmh00000000000nnnn33', 'Run the tests.', SHOP.id));
    const { out } = await rules('add', ['Run', 'the', 'tests.'], { space: 'Shop' });

    expect(seam.addRule.mock.calls[0]!.slice(1)).toEqual(['Run the tests.', SHOP]);
    expect(out).toContain('Added nnnn33 to Space "Shop". Agents get it from their next session.');
  });

  it('refuses a Space that does not exist, and lists the ones that do', async () => {
    await expect(rules('add', ['x y z'], { space: 'Nope' })).rejects.toThrow(
      'No Space named "Nope". Your Spaces: General, Shop'
    );
    expect(seam.addRule).not.toHaveBeenCalled();
  });

  it('edits by id tail', async () => {
    seam.listKnowledge.mockResolvedValue([PNPM_RULE]);
    const { out } = await rules('edit', ['rrrr11', 'Use', 'pnpm', 'only.']);

    expect(seam.editKnowledge.mock.calls[0]!.slice(1)).toEqual([PNPM_RULE, 'Use pnpm only.']);
    expect(out).toContain('Changed rrrr11.');
  });

  it('archives on rm and says how to undo it; restore reads the archived list', async () => {
    seam.listKnowledge.mockResolvedValue([PNPM_RULE]);
    const removed = await rules('rm', ['rrrr11']);
    expect(seam.setKnowledgeStatus.mock.calls[0]!.slice(1)).toEqual([PNPM_RULE, 'ARCHIVED']);
    expect(removed.out).toContain('Undo: harbor rules restore rrrr11');

    await rules('restore', ['rrrr11']);
    expect(seam.listKnowledge.mock.calls[1]![1]).toBe('ARCHIVED');
    expect(seam.setKnowledgeStatus.mock.calls[1]![2]).toBe('ACTIVE');
  });
});

describe('harbor spaces', () => {
  const spaces = async (action: 'list' | 'add' | 'rename' | 'rm', args: string[] = [], extra: { interactive?: boolean; yes?: boolean; io?: unknown } = {}) => {
    const { runSpaces, renderSpaces } = await import('../commands/spaces.js');
    const result = await runSpaces({
      endpoints: ENDPOINTS,
      action,
      args,
      interactive: extra.interactive ?? false,
      yes: extra.yes ?? false,
      ...(extra.io ? { io: extra.io as never } : {}),
    });
    return { result, out: renderSpaces(result) };
  };

  it('lists each Space with its repos and live rules', async () => {
    seam.listRepoBindings.mockResolvedValue([{ spaceId: SHOP.id }, { spaceId: SHOP.id }, { spaceId: null }]);
    seam.listKnowledge.mockResolvedValue([rule('a1', 'x', SHOP.id), rule('b2', 'y', GENERAL.id), rule('c3', 'z')]);
    const { out } = await spaces('list');

    expect(out).toContain('  General  0 repos   1 rule');
    expect(out).toContain('  Shop     2 repos   1 rule');
  });

  it('adds one, and does not make a second of a name that exists', async () => {
    seam.createSpace.mockResolvedValue({ id: 'p_new', name: 'Docs' });
    expect((await spaces('add', ['Docs'])).out).toContain('Made Space "Docs".');
    expect((await spaces('add', ['shop'])).out).toBe('There is already a Space "Shop".');
    expect(seam.createSpace).toHaveBeenCalledTimes(1);
  });

  it('renames a Space found by its current name', async () => {
    const { out } = await spaces('rename', ['Shop', 'GTM', 'cockpit']);
    expect(seam.renameSpace.mock.calls[0]!.slice(1)).toEqual([SHOP, 'GTM cockpit']);
    expect(out).toBe('Renamed Space "Shop" to "GTM cockpit".');
  });

  it('deletes only when the name is typed back, after saying what goes with it', async () => {
    const wrong = terminal('shop');
    expect((await spaces('rm', ['Shop'], { interactive: true, io: wrong.io })).out).toBe('Kept Space "Shop".');
    expect(wrong.printed()).toContain('the rules and memories filed in this Space');
    expect(seam.deleteSpace).not.toHaveBeenCalled();

    const right = terminal('Shop');
    const { out } = await spaces('rm', ['Shop'], { interactive: true, io: right.io });
    expect(seam.deleteSpace.mock.calls[0]![1]).toEqual(SHOP);
    expect(out).toBe('Deleted Space "Shop". Its repos are still on, in no Space now.');
  });

  it('with no terminal, deletes only with --yes', async () => {
    await expect(spaces('rm', ['Shop'])).rejects.toThrow('run it with --yes');
    expect(seam.deleteSpace).not.toHaveBeenCalled();
    await spaces('rm', ['Shop'], { yes: true });
    expect(seam.deleteSpace).toHaveBeenCalledTimes(1);
  });
});
