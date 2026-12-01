const conventionFindMany = jest.fn();
const bindingFindMany = jest.fn();
const bindingUpdate = jest.fn();
const guardrailFindMany = jest.fn();
const dismissalFindMany = jest.fn();
const dismissalUpsert = jest.fn();
const draftFindMany = jest.fn();
const draftFindUnique = jest.fn();
const draftUpsert = jest.fn();
const conventionFindFirst = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    convention: {
      findMany: conventionFindMany,
      findFirst: conventionFindFirst,
    },
    repoBinding: { findMany: bindingFindMany, update: bindingUpdate },
    guardrail: { findMany: guardrailFindMany },
    guardrailSuggestionDismissal: {
      findMany: dismissalFindMany,
      upsert: dismissalUpsert,
    },
    guardrailDraft: {
      findMany: draftFindMany,
      findUnique: draftFindUnique,
      upsert: draftUpsert,
    },
  },
}));

const mockResolveActor = jest.fn();
jest.mock('@/lib/utils/usage-actor', () => ({
  resolveWorkspaceUsageActor: (...args: unknown[]) => mockResolveActor(...args),
}));

jest.mock('@/lib/kg/workspace-people', () => ({
  workspacePii: jest.fn(async () => ({ posture: 'mask' })),
}));

const mockDraft = jest.fn();
jest.mock('@/lib/kg/guardrail-drafter', () => ({
  ...jest.requireActual('@/lib/kg/guardrail-drafter'),
  draftGuardrailMatcher: (...args: unknown[]) => mockDraft(...args),
}));

const mockCreate = jest.fn();
const mockPromote = jest.fn();
const mockCreateProposal = jest.fn();
const mockRuleVoices = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getGuardrailService: () => ({ create: mockCreate, promote: mockPromote }),
    getRecommendationService: () => ({
      createProposal: mockCreateProposal,
      ruleVoices: mockRuleVoices,
    }),
  },
}));

import {
  ContextScopeLevel,
  ConventionStatus,
  GuardrailMode,
  GuardrailOrigin,
  RecommendationSourceType,
} from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import {
  bodyHash,
  GuardrailSuggestionService,
} from '@/services/guardrail-suggestion.service';

const WS = 'ws_1';
const USER = 'usr_curator';
const READABLE = ['prj_alpha'];

const VERCEL_RULE = {
  id: 'conv_vercel',
  body: 'Never run `vercel --prod` from a laptop.',
  scopeLevel: ContextScopeLevel.PROJECT,
  spaceId: 'prj_alpha',
  spaceIds: ['prj_alpha'],
};
const PROSE_RULE = {
  id: 'conv_prose',
  body: 'Prefer named exports over default exports.',
  scopeLevel: ContextScopeLevel.WORKSPACE,
  spaceId: null,
  spaceIds: [],
};

function matcherDraft(rule = VERCEL_RULE, hash = bodyHash(rule.body)) {
  return {
    conventionId: rule.id,
    bodyHash: hash,
    outcome: 'matcher',
    matcher: { program: 'vercel', flags: ['--prod'] },
    title: null,
  };
}

describe('GuardrailSuggestionService', () => {
  let service: GuardrailSuggestionService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new GuardrailSuggestionService();
    conventionFindMany.mockResolvedValue([VERCEL_RULE, PROSE_RULE]);
    bindingFindMany.mockResolvedValue([]);
    guardrailFindMany.mockResolvedValue([]);
    dismissalFindMany.mockResolvedValue([]);
    draftFindMany.mockResolvedValue([]);
    mockResolveActor.mockResolvedValue('usr_owner');
    mockCreate.mockImplementation(async (_ws, _user, input) => ({
      id: `gr_${(input.matcher as { id: string }).id}`,
      title: input.title,
    }));
    mockPromote.mockResolvedValue({});
    mockCreateProposal.mockResolvedValue({ id: 'rec_1' });
    mockRuleVoices.mockResolvedValue(new Map());
    draftFindUnique.mockResolvedValue(null);
  });

  describe('list', () => {
    it('reads only the live rules this reader can see', async () => {
      await service.list(WS, READABLE);
      expect(conventionFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            workspaceId: WS,
            status: ConventionStatus.ACTIVE,
            OR: visibleScopeArms(READABLE, { multiTarget: true }),
          },
        })
      );
    });

    it('reads only repos in the workspace or a Space this reader is in', async () => {
      await service.list(WS, READABLE);
      expect(bindingFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            workspaceId: WS,
            OR: [{ spaceId: null }, { spaceId: { in: READABLE } }],
          },
        })
      );
    });

    it('counts a rule that names no command as nothing to draft', async () => {
      const { undrafted } = await service.list(WS, READABLE);
      expect(undrafted).toBe(1);
    });

    it('offers a drafted rule, titled by the rule itself when it fits', async () => {
      draftFindMany.mockResolvedValue([matcherDraft()]);
      const { suggestions, undrafted } = await service.list(WS, READABLE);
      expect(undrafted).toBe(0);
      expect(suggestions).toEqual([
        expect.objectContaining({
          key: 'rule:conv_vercel',
          title: VERCEL_RULE.body,
          command: 'vercel --prod',
        }),
      ]);
    });

    it('ignores a draft of an older wording, so an edited rule is drafted again', async () => {
      draftFindMany.mockResolvedValue([
        matcherDraft(VERCEL_RULE, bodyHash('old text')),
      ]);
      const { suggestions, undrafted } = await service.list(WS, READABLE);
      expect(suggestions).toEqual([]);
      expect(undrafted).toBe(1);
    });
  });

  // A rule a person stated, offered with
  // their words as evidence.
  describe('the words a person stated a rule in', () => {
    const SPOKEN = { ...VERCEL_RULE, recommendationId: 'rec_vercel' };

    it("rides on the rule source as the suggestion's evidence", async () => {
      conventionFindMany.mockResolvedValue([SPOKEN]);
      draftFindMany.mockResolvedValue([matcherDraft()]);
      mockRuleVoices.mockResolvedValue(
        new Map([
          [
            'rec_vercel',
            {
              author: { name: 'Maya R.', email: 'maya@acme.dev' },
              statedBy: 'never deploy to prod from your laptop',
            },
          ],
        ])
      );

      const { suggestions } = await service.list(WS, READABLE);

      expect(mockRuleVoices).toHaveBeenCalledWith(WS, ['rec_vercel']);
      expect(suggestions[0].sources[0]).toMatchObject({
        kind: 'rule',
        conventionId: 'conv_vercel',
        statedBy: 'never deploy to prod from your laptop',
        saidBy: { name: 'Maya R.', email: 'maya@acme.dev' },
      });
    });

    it('still offers the suggestion when the words cannot be read', async () => {
      conventionFindMany.mockResolvedValue([SPOKEN]);
      draftFindMany.mockResolvedValue([matcherDraft()]);
      mockRuleVoices.mockRejectedValue(new Error('pg down'));

      const { suggestions } = await service.list(WS, READABLE);

      expect(suggestions).toHaveLength(1);
      expect(suggestions[0].sources[0]).not.toHaveProperty('statedBy');
    });
  });

  // One rule, drafted the moment a person
  // stated it, so it is a suggestion before anyone opens the page.
  describe('draftRule', () => {
    const SPOKEN = { ...VERCEL_RULE, recommendationId: 'rec_vercel' };

    it('drafts and caches one live rule that names a command', async () => {
      conventionFindFirst.mockResolvedValue(SPOKEN);
      mockDraft.mockResolvedValue({
        outcome: 'matcher',
        matcher: { program: 'vercel', flags: ['--prod'] },
        title: null,
        reason: 'names it',
      });

      expect(await service.draftRule(WS, 'conv_vercel')).toBe('drafted');
      expect(conventionFindFirst.mock.calls[0][0].where).toEqual({
        id: 'conv_vercel',
        workspaceId: WS,
        status: ConventionStatus.ACTIVE,
      });
      expect(mockDraft.mock.calls[0][0]).toMatchObject({
        ruleBody: VERCEL_RULE.body,
        pii: { posture: 'mask' },
        meter: {
          workspaceId: WS,
          userId: 'usr_owner',
          feature: 'guardrail_draft',
        },
      });
      expect(draftUpsert.mock.calls[0][0].create).toMatchObject({
        workspaceId: WS,
        conventionId: 'conv_vercel',
        bodyHash: bodyHash(VERCEL_RULE.body),
        outcome: 'matcher',
      });
      // It files an answer, never a guardrail.
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockPromote).not.toHaveBeenCalled();
    });

    it('asks nothing about prose, a gone rule, or a wording already answered', async () => {
      conventionFindFirst.mockResolvedValueOnce({
        ...PROSE_RULE,
        recommendationId: null,
      });
      expect(await service.draftRule(WS, 'conv_prose')).toBe('skipped');

      conventionFindFirst.mockResolvedValueOnce(null);
      expect(await service.draftRule(WS, 'conv_gone')).toBe('skipped');

      conventionFindFirst.mockResolvedValueOnce(SPOKEN);
      draftFindUnique.mockResolvedValueOnce({ conventionId: 'conv_vercel' });
      expect(await service.draftRule(WS, 'conv_vercel')).toBe('skipped');

      expect(mockDraft).not.toHaveBeenCalled();
    });

    it('caches nothing when the drafter fails, so the page asks again', async () => {
      conventionFindFirst.mockResolvedValue(SPOKEN);
      mockDraft.mockResolvedValue({ outcome: 'failed', reason: 'timeout' });

      expect(await service.draftRule(WS, 'conv_vercel')).toBe('failed');
      expect(draftUpsert).not.toHaveBeenCalled();
    });
  });

  describe('draftPending', () => {
    it('caches a matcher and an unbindable answer, and not a failure', async () => {
      conventionFindMany.mockResolvedValue([
        VERCEL_RULE,
        { ...VERCEL_RULE, id: 'conv_b', body: 'Use `psql` read-only.' },
        { ...VERCEL_RULE, id: 'conv_c', body: 'Never `git push` on Fridays.' },
      ]);
      mockDraft
        .mockResolvedValueOnce({
          outcome: 'matcher',
          matcher: { program: 'vercel', flags: ['--prod'] },
          title: null,
          reason: 'names it',
        })
        .mockResolvedValueOnce({ outcome: 'unbindable', reason: 'a habit' })
        .mockResolvedValueOnce({ outcome: 'failed', reason: 'timeout' });

      const result = await service.draftPending(WS, READABLE);

      expect(result).toEqual({ drafted: 2, remaining: 1 });
      expect(draftUpsert).toHaveBeenCalledTimes(2);
      expect(draftUpsert.mock.calls.map((c) => c[0].create.outcome)).toEqual([
        'matcher',
        'unbindable',
      ]);
    });

    it('bills the workspace owner, and nobody when there is none', async () => {
      mockDraft.mockResolvedValue({ outcome: 'unbindable', reason: 'x' });
      await service.draftPending(WS, READABLE);
      expect(mockDraft.mock.calls[0][0].meter).toEqual({
        workspaceId: WS,
        userId: 'usr_owner',
        feature: 'guardrail_draft',
      });

      jest.clearAllMocks();
      mockResolveActor.mockResolvedValue(null);
      mockDraft.mockResolvedValue({ outcome: 'unbindable', reason: 'x' });
      await service.draftPending(WS, READABLE);
      expect(mockDraft.mock.calls[0][0].meter).toBeUndefined();
    });

    it('asks nothing about a rule already answered for this wording', async () => {
      draftFindMany.mockResolvedValue([matcherDraft()]);
      expect(await service.draftPending(WS, READABLE)).toEqual({
        drafted: 0,
        remaining: 0,
      });
      expect(mockDraft).not.toHaveBeenCalled();
    });

    it('runs one pass per workspace, however many tabs ask', async () => {
      let release: () => void = () => undefined;
      mockDraft.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ outcome: 'unbindable', reason: 'x' });
          })
      );
      const first = service.draftPending(WS, READABLE);
      const second = new GuardrailSuggestionService().draftPending(
        WS,
        READABLE
      );
      await new Promise((r) => setImmediate(r));
      release();
      expect(await first).toEqual(await second);
      expect(mockDraft).toHaveBeenCalledTimes(1);
    });
  });

  describe('accept', () => {
    it('creates the server’s own copy, in the rule’s Space, and blocks', async () => {
      draftFindMany.mockResolvedValue([matcherDraft()]);
      const result = await service.accept(WS, USER, READABLE, [
        'rule:conv_vercel',
      ]);

      const input = mockCreate.mock.calls[0][2];
      expect(input).toMatchObject({
        title: VERCEL_RULE.body,
        origin: GuardrailOrigin.AUTHORED,
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceId: 'prj_alpha',
        conventionId: 'conv_vercel',
        matcher: { program: 'vercel', flags: ['--prod'] },
        suggestedFrom: {
          sources: [{ kind: 'rule', conventionId: 'conv_vercel' }],
        },
      });
      expect(mockPromote).toHaveBeenCalledWith(
        expect.stringMatching(/^gr_vercel-prod-/),
        WS,
        USER,
        GuardrailMode.BLOCK,
        READABLE
      );
      expect(result.missing).toEqual([]);
      expect(result.created).toHaveLength(1);
    });

    it('creates a repo’s suggestion for the whole workspace', async () => {
      bindingFindMany.mockResolvedValue([
        { originUrl: 'git@gitlab.com:acme/api.git', guardrailFacts: null },
      ]);
      await service.accept(WS, USER, READABLE, ['git-reset-hard']);
      expect(mockCreate.mock.calls[0][2]).toMatchObject({
        scopeLevel: ContextScopeLevel.WORKSPACE,
        spaceId: null,
        conventionId: null,
        matcher: { id: 'git-reset-hard' },
      });
    });

    it('adds a library entry no repo is seen to use, with no workspace source', async () => {
      const result = await service.accept(WS, USER, READABLE, ['npm-publish']);
      expect(mockCreate.mock.calls[0][2]).toMatchObject({
        scopeLevel: ContextScopeLevel.WORKSPACE,
        conventionId: null,
        matcher: { id: 'npm-publish', program: 'npm' },
        suggestedFrom: null,
      });
      expect(result.missing).toEqual([]);
    });

    it('never adds a Prisma built-in from the library, since it is not offered', async () => {
      const result = await service.accept(WS, USER, READABLE, [
        'prisma-db-push',
      ]);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(result.missing).toEqual(['prisma-db-push']);
    });

    it('never adds a library entry a guardrail already covers, by id or by shape', async () => {
      guardrailFindMany.mockResolvedValue([
        { matcher: { id: 'npm-publish' }, conventionId: null },
        // Hand-written, under its own id, for the same command.
        {
          matcher: {
            id: 'gr_mine',
            program: 'git',
            argv: ['reset'],
            flags: ['--hard'],
          },
          conventionId: null,
        },
      ]);
      const result = await service.accept(WS, USER, READABLE, [
        'npm-publish',
        'git-reset-hard',
      ]);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(result.missing).toEqual(['npm-publish', 'git-reset-hard']);
    });

    it('reports a key it no longer offers instead of trusting the request', async () => {
      guardrailFindMany.mockResolvedValue([
        { matcher: { id: 'rm-recursive' }, conventionId: null },
      ]);
      const result = await service.accept(WS, USER, READABLE, [
        'rm-recursive',
        'rule:conv_nope',
      ]);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(result).toEqual({
        created: [],
        missing: ['rm-recursive', 'rule:conv_nope'],
      });
    });
  });

  describe('dismiss', () => {
    beforeEach(() => {
      bindingFindMany.mockResolvedValue([
        { originUrl: 'https://gitlab.com/acme/api', guardrailFacts: null },
      ]);
    });

    it('turns a reason into a proposed rule that names the command', async () => {
      const result = await service.dismiss(
        WS,
        USER,
        READABLE,
        'git-reset-hard',
        'we reset hard on throwaway branches all the time'
      );
      expect(mockCreateProposal).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'About `git reset --hard`: we reset hard on throwaway branches all the time',
          sourceType: RecommendationSourceType.MANUAL,
          capturedBy: 'guardrail-suggestion',
          originatorId: USER,
          workspaceId: WS,
        })
      );
      expect(dismissalUpsert).toHaveBeenCalledWith({
        where: { workspaceId_key: { workspaceId: WS, key: 'git-reset-hard' } },
        create: {
          workspaceId: WS,
          key: 'git-reset-hard',
          recommendationId: 'rec_1',
        },
        update: { recommendationId: 'rec_1' },
      });
      expect(result).toEqual({ proposalId: 'rec_1' });
    });

    it('files nothing into Review without a reason', async () => {
      await service.dismiss(WS, USER, READABLE, 'git-reset-hard', '   ');
      expect(mockCreateProposal).not.toHaveBeenCalled();
      expect(dismissalUpsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: {
            workspaceId: WS,
            key: 'git-reset-hard',
            recommendationId: null,
          },
        })
      );
    });
  });

  describe('saveRepoFacts', () => {
    const facts = { tools: ['prisma' as const], scripts: [], denies: [] };

    it('finds the binding whatever spelling of the origin each side used', async () => {
      bindingFindMany.mockResolvedValue([
        { id: 'rb_other', originUrl: 'https://gitlab.com/acme/web' },
        { id: 'rb_api', originUrl: 'git@gitlab.com:acme/api.git' },
      ]);
      await service.saveRepoFacts(WS, 'https://gitlab.com/acme/api', facts);
      expect(bindingFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { workspaceId: WS } })
      );
      expect(bindingUpdate).toHaveBeenCalledWith({
        where: { id: 'rb_api' },
        data: { guardrailFacts: facts, guardrailFactsAt: expect.any(Date) },
      });
    });

    it('is a 404 for a repo this workspace has not bound', async () => {
      bindingFindMany.mockResolvedValue([]);
      await expect(
        service.saveRepoFacts(WS, 'https://gitlab.com/acme/api', facts)
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(bindingUpdate).not.toHaveBeenCalled();
    });
  });
});
