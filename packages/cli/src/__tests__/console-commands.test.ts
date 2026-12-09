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
  dismissReviewItems: vi.fn(),
  approveDrafts: vi.fn(),
  archiveKnowledge: vi.fn(),
  listHeldHowToEdits: vi.fn(),
  decideHowToEdit: vi.fn(),
  listQueues: vi.fn(),
  markReviewed: vi.fn(),
  rescopeKnowledge: vi.fn(),
  listKnowledge: vi.fn(),
  addRule: vi.fn(),
  editKnowledge: vi.fn(),
  setKnowledgeStatus: vi.fn(),
  renameSpace: vi.fn(),
  deleteSpace: vi.fn(),
  updateRepoBinding: vi.fn(),
  readRepoRegistry: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listSpaces: seam.listSpaces,
  createSpace: seam.createSpace,
  listRepoBindings: seam.listRepoBindings,
  updateRepoBinding: seam.updateRepoBinding,
}));
vi.mock('../repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../repos.js')>()),
  readRepoRegistry: seam.readRepoRegistry,
}));
vi.mock('../console-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../console-api.js')>()),
  signedInSession: vi.fn(async () => SESSION),
  listReviewItems: seam.listReviewItems,
  approveReviewItem: seam.approveReviewItem,
  approveReviewItems: seam.approveReviewItems,
  dismissReviewItem: seam.dismissReviewItem,
  dismissReviewItems: seam.dismissReviewItems,
  approveDrafts: seam.approveDrafts,
  archiveKnowledge: seam.archiveKnowledge,
  listHeldHowToEdits: seam.listHeldHowToEdits,
  decideHowToEdit: seam.decideHowToEdit,
  listQueues: seam.listQueues,
  markReviewed: seam.markReviewed,
  rescopeKnowledge: seam.rescopeKnowledge,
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
  seam.listHeldHowToEdits.mockResolvedValue([]);
  seam.dismissReviewItems.mockImplementation(async (_s: unknown, ids: string[]) => ({
    dismissed: ids.length,
    failed: 0,
    firstError: null,
    failedIds: [],
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('harbor review', () => {
  const review = async (opts: {
    action: 'walk' | 'list' | 'approve' | 'dismiss' | 'edit' | 'keep' | 'confirm';
    ids?: string[];
    all?: boolean;
    io?: unknown;
  }) => {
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
    // A dismiss goes through bulk-dismiss, as the page's does.
    expect(seam.dismissReviewItems.mock.calls[0]![1]).toEqual([third.id]);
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
    expect(seam.dismissReviewItems).not.toHaveBeenCalled();
  });

  const DRAFT = { ...rule('cmh00000000000dddd44', 'Run lint before a commit.'), status: 'DRAFT' as const };
  const HELD = {
    howToId: 'cmh00000000000hhhh55',
    version: 3,
    title: 'Release the CLI',
    whenToUse: 'when publishing',
    spaceName: 'General',
    liveVersion: 2,
    createdAt: new Date().toISOString(),
  };

  it('lists drafts and held how-to edits beside the proposals, as the page inbox does', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    seam.listKnowledge.mockResolvedValue([DRAFT]);
    seam.listHeldHowToEdits.mockResolvedValue([HELD]);
    const { out } = await review({ action: 'list' });

    expect(seam.listKnowledge.mock.calls[0]![1]).toBe('DRAFT');
    expect(out).toContain('3 items waiting for review.');
    expect(out).toContain('dddd44  Draft rule');
    expect(out).toContain('hh55v3  How-to edit');
    expect(out).toContain('Release the CLI: version 3, agents get version 2');
  });

  it('approves a mixed pick on each family\'s own route', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    seam.listKnowledge.mockResolvedValueOnce([DRAFT]).mockResolvedValueOnce([]);
    seam.listHeldHowToEdits.mockResolvedValueOnce([HELD]).mockResolvedValueOnce([]);
    seam.approveReviewItems.mockResolvedValue({ approved: 1, failed: 0, firstError: null });
    seam.listReviewItems.mockResolvedValueOnce([PNPM]).mockResolvedValueOnce([]);

    const { out } = await review({ action: 'approve', all: true });

    expect(seam.approveReviewItems.mock.calls[0]![1]).toEqual([PNPM.id]);
    expect(seam.approveDrafts.mock.calls[0]![1]).toEqual([DRAFT]);
    expect(seam.decideHowToEdit.mock.calls[0]!.slice(1)).toEqual([HELD, 'approve']);
    expect(out).toBe('Done: 3 approved.');
  });

  it('dismisses in bulk, archives a draft and rejects a how-to edit', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    seam.listKnowledge.mockResolvedValue([DRAFT]);
    seam.listHeldHowToEdits.mockResolvedValue([HELD]);

    await review({ action: 'dismiss', ids: ['aaaa11', 'dddd44', 'hh55v3'] });

    expect(seam.dismissReviewItems.mock.calls[0]![1]).toEqual([PNPM.id]);
    expect(seam.archiveKnowledge.mock.calls[0]![1]).toEqual(DRAFT);
    expect(seam.decideHowToEdit.mock.calls[0]!.slice(1)).toEqual([HELD, 'reject']);
  });

  it('edit approves with new words, with no terminal', async () => {
    seam.listReviewItems.mockResolvedValue([PNPM]);
    seam.listKnowledge.mockResolvedValue([DRAFT]);

    await review({ action: 'edit', ids: ['aaaa11', 'Use', 'pnpm', 'only.'] });
    expect(seam.approveReviewItem.mock.calls[0]!.slice(1)).toEqual([PNPM, 'Use pnpm only.']);

    await review({ action: 'edit', ids: ['dddd44', 'Run', 'lint', 'first.'] });
    expect(seam.editKnowledge.mock.calls[0]!.slice(1)).toEqual([DRAFT, 'Run lint first.']);
    expect(seam.approveDrafts.mock.calls[0]![1]).toEqual([DRAFT]);
  });

  it('keep and confirm stamp the review date on the queue row named', async () => {
    const unused = { id: 'cmh00000000000kkkk66', kind: 'CONVENTION', title: 'Old rule', lastReviewedAt: null };
    const stale = { id: 'cmh00000000000cccc77', kind: 'FACT', title: 'Port 4100', lastReviewedAt: null };
    seam.listQueues.mockResolvedValue({ pruning: [unused], verification: [stale] });

    expect((await review({ action: 'keep' })).out).toContain('kkkk66  Old rule');
    expect((await review({ action: 'keep', ids: ['kkkk66'] })).out).toContain('Kept 1 rule.');
    expect(seam.markReviewed.mock.calls[0]![1]).toEqual(unused);
    expect((await review({ action: 'confirm', ids: ['cccc77'] })).out).toContain('the review clock restarts');
    expect(seam.markReviewed.mock.calls[1]![1]).toEqual(stale);
    await expect(review({ action: 'confirm', ids: ['kkkk66'] })).rejects.toThrow('No rule to check with id "kkkk66"');
  });
});

describe('harbor rules', () => {
  const rules = async (action: 'list' | 'search' | 'add' | 'edit' | 'rm' | 'restore' | 'move', args: string[] = [], extra: { space?: string; archived?: boolean; all?: boolean } = {}) => {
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
    // The archive route the page's Archive uses.
    expect(seam.archiveKnowledge.mock.calls[0]![1]).toEqual(PNPM_RULE);
    expect(seam.setKnowledgeStatus).not.toHaveBeenCalled();
    expect(removed.out).toContain('Undo: harbor rules restore rrrr11');

    await rules('restore', ['rrrr11']);
    expect(seam.listKnowledge.mock.calls[1]![1]).toBe('ARCHIVED');
    expect(seam.setKnowledgeStatus.mock.calls[0]![2]).toBe('ACTIVE');
  });

  it('moves rules to a Space, or every Space, through the Library\'s change of Space', async () => {
    seam.listKnowledge.mockResolvedValue([PNPM_RULE, PATHSPEC]);
    seam.rescopeKnowledge.mockResolvedValue({ rescoped: 1 });

    const moved = await rules('move', ['ssss22', 'to', 'Shop']);
    expect(seam.rescopeKnowledge.mock.calls[0]!.slice(1)).toEqual([[PATHSPEC], SHOP]);
    expect(moved.out).toContain('Moved 1 rule to Space "Shop".');

    await rules('move', ['rrrr11', 'to', 'everywhere']);
    expect(seam.rescopeKnowledge.mock.calls[1]![2]).toBeNull();

    await expect(rules('move', ['rrrr11', 'to', 'Nope'])).rejects.toThrow('No Space named "Nope"');
    await expect(rules('move', ['rrrr11'])).rejects.toThrow('harbor rules move <id>');
  });
});

describe('harbor spaces', () => {
  const spaces = async (
    action: 'list' | 'add' | 'rename' | 'rm' | 'show' | 'move' | 'unbind',
    args: string[] = [],
    extra: { interactive?: boolean; yes?: boolean; io?: unknown } = {}
  ) => {
    const { runSpaces, renderSpaces } = await import('../commands/spaces.js');
    const result = await runSpaces({
      endpoints: ENDPOINTS,
      action,
      args,
      interactive: extra.interactive ?? false,
      yes: extra.yes ?? false,
      ...(extra.io ? { io: extra.io as never } : {}),
      cwd: '/work',
    });
    return { result, out: renderSpaces(result) };
  };

  const SHOP_API = { id: 'b_shop', originUrl: 'https://github.com/acme/shop-api', displayName: null, spaceId: SHOP.id, spaceName: 'Shop' };
  const DOCS = { id: 'b_docs', originUrl: 'https://github.com/acme/docs', displayName: null, spaceId: null, spaceName: null };
  const bound = (): void => {
    seam.listRepoBindings.mockResolvedValue([SHOP_API, DOCS]);
    seam.readRepoRegistry.mockResolvedValue([
      { originUrl: 'https://github.com/acme/shop-api', path: '/work/shop-api', addedAt: '2026-12-01T00:00:00.000Z' },
    ]);
    seam.updateRepoBinding.mockImplementation(async (_a: string, _t: string, _w: string, id: string, input: { spaceId: string | null }) => ({
      ...(id === SHOP_API.id ? SHOP_API : DOCS),
      spaceId: input.spaceId,
    }));
  };

  it('shows a Space\'s repos with their folders, and the remote for one bound elsewhere', async () => {
    bound();
    seam.listRepoBindings.mockResolvedValue([SHOP_API, { ...DOCS, spaceId: SHOP.id }]);
    const { out, result } = await spaces('show', ['shop']);
    expect(result.repos).toEqual([
      { name: 'shop-api', path: '/work/shop-api', originUrl: 'https://github.com/acme/shop-api' },
      { name: 'docs', path: null, originUrl: 'https://github.com/acme/docs' },
    ]);
    expect(out).toContain('shop-api  /work/shop-api');
    expect(out).toContain('docs      https://github.com/acme/docs');
  });

  it('says how to fill an empty Space', async () => {
    bound();
    expect((await spaces('show', ['General'])).out).toContain('harbor spaces move <repo> <space>');
  });

  it('moves a repo named by its folder name, through the same binding update bind uses', async () => {
    bound();
    const { out } = await spaces('move', ['shop-api', 'General']);
    expect(seam.updateRepoBinding.mock.calls[0]!.slice(3)).toEqual(['b_shop', { spaceId: GENERAL.id }]);
    expect(out).toBe('Moved shop-api to Space "General".');
  });

  it('moves a repo named by its path, relative to where it runs', async () => {
    bound();
    await spaces('move', ['./shop-api', 'General']);
    expect(seam.updateRepoBinding.mock.calls[0]![3]).toBe('b_shop');
  });

  it('does nothing when the repo is already in that Space', async () => {
    bound();
    expect((await spaces('move', ['shop-api', 'Shop'])).out).toBe('shop-api is already in Space "Shop".');
    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
  });

  it('refuses an unknown repo or Space and names the choices', async () => {
    bound();
    await expect(spaces('move', ['nope', 'Shop'])).rejects.toThrow('Bound repos: shop-api, docs');
    await expect(spaces('move', ['shop-api', 'Nope'])).rejects.toThrow('Your Spaces: General, Shop');
    await expect(spaces('move', ['shop-api'])).rejects.toThrow('harbor spaces move <repo> <space>');
    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
  });

  it('unbinds a repo from its Space and keeps Harbor on there', async () => {
    bound();
    const { out } = await spaces('unbind', ['shop-api']);
    expect(seam.updateRepoBinding.mock.calls[0]!.slice(3)).toEqual(['b_shop', { spaceId: null }]);
    expect(out).toBe('Took shop-api out of Space "Shop". Harbor stays on there; it reads knowledge for all Spaces.');
  });

  it('says so when the repo is in no Space already', async () => {
    bound();
    expect((await spaces('unbind', ['docs'])).out).toBe('docs is in no Space already.');
    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
  });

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
