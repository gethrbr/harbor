/**
 * The same words in two agents' files (the global CLAUDE.md and Codex's
 * AGENTS.md) are one rule to share: sending them, or picking both, makes one
 * Harbor rule, never two identical ones.
 */
import type { KnowledgeItem, KnowledgeSnapshot } from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

const TEXT = 'Answer in short paragraphs.';

const copy = (
  id: string,
  path: string,
  kind: KnowledgeItem['source']['kind'],
  agent: KnowledgeItem['loadedBy'][number],
  text = TEXT
): KnowledgeItem => ({
  id,
  text,
  source: { kind, path, line: 40 },
  repoId: null,
  loadedBy: [agent],
  heading: null,
  writtenAt: null,
});

describe('sharing the same words from two files', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    home.restore();
  });

  const scan = async (): Promise<{
    service: KnowledgeService;
    harbor: ReturnType<typeof fakeHarbor>;
    ids: string[];
    shareId: string;
  }> => {
    const base = fixtureSnapshot('multi');
    const items = [
      copy(
        'copy-claude',
        '/Users/dev/.claude/CLAUDE.md',
        'claude-md',
        'claude'
      ),
      // The same words, spaced and cased differently.
      copy(
        'copy-codex',
        '/Users/dev/.codex/AGENTS.md',
        'agents-md',
        'codex',
        '  answer in short   paragraphs. '
      ),
    ];
    const snapshot: KnowledgeSnapshot = {
      ...base,
      items: [...base.items, ...items],
    };
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', snapshot);
    const share = (await service.findings('user-1', undefined, 'open')).find(
      (f) =>
        f.kind === 'share' &&
        f.evidence.some((e) => e.path === '/Users/dev/.codex/AGENTS.md')
    );
    expect(share).toBeDefined();
    expect(share!.evidence.filter((e) => e.line === 40)).toHaveLength(2);
    return { service, harbor, ids: items.map((i) => i.id), shareId: share!.id };
  };

  const made = (harbor: ReturnType<typeof fakeHarbor>): string[] =>
    harbor.rules
      .filter((r) => r.text.toLowerCase().includes('short'))
      .map((r) => r.text);

  it('picking both copies makes one Harbor rule', async () => {
    const { service, harbor, ids, shareId } = await scan();
    await service.decide('user-1', shareId, 'pick', ids);
    expect(made(harbor)).toEqual([TEXT]);
  });

  it('picking only the second copy still sends it', async () => {
    const { service, harbor, ids, shareId } = await scan();
    await service.decide('user-1', shareId, 'pick', [ids[1]!]);
    expect(made(harbor)).toEqual([TEXT]);
  });

  it('sending them all makes one Harbor rule for the two copies', async () => {
    const { service, harbor, shareId } = await scan();
    await service.decide('user-1', shareId, 'send');
    expect(made(harbor)).toEqual([TEXT]);
  });
});
