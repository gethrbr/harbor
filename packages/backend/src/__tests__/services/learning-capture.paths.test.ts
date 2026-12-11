/**
 * The capture path's branches: auto-insert and its failures, the scope
 * ladder, a stated horizon, the agent check, a named rule, a detected
 * contradiction held or replaced, a repeat folded into its rule, and the
 * newest-wins settles the sweep shares.
 *
 * Every collaborator the capture calls is replaced, so each test names the
 * answer it gets and asserts what the capture does with it. The decision
 * logic (tiers, review policy, hold reasons) is the real code.
 */

const gateMock = jest.fn();
jest.mock('@/services/contradiction-gate', () => ({
  __esModule: true,
  resolveContradictsLiveAtom: (...args: unknown[]) => gateMock(...args),
}));

const modelMock = jest.fn();
jest.mock('@/services/contradiction.service', () => ({
  __esModule: true,
  conflictModelAvailable: () => modelMock(),
}));

const staging = {
  recordLearning: jest.fn(),
  suggestSelected: jest.fn(),
  markChunkAutoInserted: jest.fn(),
  updateStagedFields: jest.fn(),
  discardChunk: jest.fn(),
};
const recommendations = {
  autoPromoteLearning: jest.fn(),
  recordAutoContradiction: jest.fn(),
  findSuppressedByBody: jest.fn(),
  resolveRoutedConflict: jest.fn(),
  createProposal: jest.fn(),
};
const neighboursMock = jest.fn();
const reinforceMock = jest.fn();
const draftRuleMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  __esModule: true,
  serviceRegistry: {
    getStagingService: () => staging,
    getRecommendationService: () => recommendations,
    getContradictionService: () => ({ neighboursToCheck: neighboursMock }),
    getKnowledgeGraphService: () => ({
      reinforceFromCaptureDedupe: reinforceMock,
    }),
    getGuardrailSuggestionService: () => ({ draftRule: draftRuleMock }),
  },
}));

const settingsMock = jest.fn();
jest.mock('@/services/workspace-agent-governance.service', () => ({
  __esModule: true,
  WorkspaceAgentGovernanceService: class {
    getCaptureSettings = (...args: unknown[]): unknown => settingsMock(...args);
  },
}));

const contextScopeMock = jest.fn();
jest.mock('@/services/context-scope-resolver', () => ({
  __esModule: true,
  assertSpacesInWorkspace: jest.fn().mockResolvedValue(undefined),
  resolveContextScope: (...args: unknown[]) => contextScopeMock(...args),
}));

const sessionScopeMock = jest.fn();
jest.mock('@/services/session-retrieval-log.service', () => ({
  __esModule: true,
  resolveSessionCaptureScope: (...args: unknown[]) => sessionScopeMock(...args),
}));

const trackMock = jest.fn();
jest.mock('@/lib/utils/kg-telemetry', () => ({
  __esModule: true,
  trackKgEvent: (...args: unknown[]) => trackMock(...args),
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('@/lib/utils/db', () => ({ __esModule: true, prisma: {} }));

const readIncumbentMock = jest.fn();
jest.mock('@/services/conflict-incumbent', () => ({
  ...jest.requireActual('@/services/conflict-incumbent'),
  readActiveIncumbent: (...args: unknown[]) => readIncumbentMock(...args),
}));

const budgetMock = jest.fn();
jest.mock('@/services/newest-wins-budget', () => ({
  __esModule: true,
  newestWinsBudgetLeft: (...args: unknown[]) => budgetMock(...args),
}));

const replacesMock = jest.fn();
jest.mock('@/services/replaces-target', () => ({
  __esModule: true,
  resolveReplacesTarget: (...args: unknown[]) => replacesMock(...args),
}));

const attestMock = jest.fn();
jest.mock('@/lib/kg/stated-by', () => ({
  __esModule: true,
  attestStatedBy: (...args: unknown[]) => attestMock(...args),
}));

const keptClaimMock = jest.fn();
jest.mock('@/lib/kg/kept-claim', () => ({
  __esModule: true,
  keptClaimAfterCorrection: (...args: unknown[]) => keptClaimMock(...args),
}));

jest.mock('@/lib/kg/workspace-people', () => ({
  __esModule: true,
  workspacePii: jest.fn().mockResolvedValue(undefined),
}));

const usageActorMock = jest.fn();
jest.mock('@/lib/utils/usage-actor', () => ({
  __esModule: true,
  resolveWorkspaceUsageActor: (...args: unknown[]) => usageActorMock(...args),
}));

import {
  ConflictEntityType,
  ConflictLabel,
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  LearningKind,
} from '@prisma/client';

import logger from '@/lib/utils/logger';
import type { ConflictIncumbent } from '@/services/conflict-incumbent';
import {
  type CaptureLearningParams,
  captureLearning,
  captureLearningOrAsk,
  isPersonStated,
  keepStandingRule,
  KEPT_CLAIM_CAPTURED_BY,
  landBeside,
  replaceWithNewer,
  settleNewestWins,
} from '@/services/learning-capture.service';

const warn = logger.warn as jest.Mock;
const WS = 'ws_1';
const USER = 'user_1';
const CONTENT = 'Use pnpm for every install in this repo.';

interface Chunk {
  id: string;
  workspaceId: string;
  userId: string | null;
  suggestedAt: Date | null;
  content: string;
}

function chunk(over: Partial<Chunk> = {}): Chunk {
  return {
    id: 'chunk_1',
    workspaceId: WS,
    userId: USER,
    suggestedAt: null,
    content: CONTENT,
    ...over,
  };
}

function incumbent(over: Partial<ConflictIncumbent> = {}): ConflictIncumbent {
  return {
    entityType: ConflictEntityType.CONVENTION,
    id: 'conv_old',
    body: 'Use yarn for every install.',
    category: ConventionCategory.TOOLING,
    ownerId: USER,
    autoProvisional: false,
    source: ConventionSource.MANUAL,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    recommendationId: null,
    scopeLevel: ContextScopeLevel.WORKSPACE,
    spaceId: null,
    createdBy: { name: 'Dana', email: 'dana@example.test' },
    ...over,
  };
}

function params(
  over: Partial<CaptureLearningParams> = {}
): CaptureLearningParams {
  return {
    workspaceId: WS,
    userId: USER,
    sessionId: 'sess_1',
    kind: LearningKind.CONVENTION,
    content: CONTENT,
    hasSidebar: false,
    scope: { level: 'workspace' },
    ...over,
  };
}

function contradiction(over: Record<string, unknown> = {}): unknown {
  return {
    contradicts: true,
    incumbent: {
      id: 'conv_old',
      body: 'Use yarn for every install.',
      entityType: ConflictEntityType.CONVENTION,
    },
    score: 0.9,
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  gateMock.mockResolvedValue({ contradicts: false });
  modelMock.mockReturnValue(true);
  staging.recordLearning.mockResolvedValue({
    status: 'recorded',
    chunk: chunk(),
  });
  staging.suggestSelected.mockResolvedValue({
    suggested: [chunk({ suggestedAt: new Date() })],
    recommendationIds: ['rec_1'],
  });
  staging.markChunkAutoInserted.mockResolvedValue(chunk());
  staging.updateStagedFields.mockResolvedValue(chunk());
  staging.discardChunk.mockResolvedValue(undefined);
  recommendations.autoPromoteLearning.mockResolvedValue({
    conventionId: 'conv_new',
  });
  recommendations.recordAutoContradiction.mockResolvedValue({
    conflictId: 'conflict_1',
  });
  recommendations.findSuppressedByBody.mockResolvedValue(null);
  recommendations.resolveRoutedConflict.mockResolvedValue({
    conventionId: 'conv_new',
  });
  recommendations.createProposal.mockResolvedValue({ id: 'rec_kept' });
  neighboursMock.mockResolvedValue([]);
  reinforceMock.mockResolvedValue(undefined);
  draftRuleMock.mockResolvedValue(undefined);
  settingsMock.mockResolvedValue({
    kgAutoModeCeiling: 'auto',
    reviewPolicy: 'none',
  });
  contextScopeMock.mockResolvedValue({ resolvedSpaceId: null });
  sessionScopeMock.mockResolvedValue({ spaceId: null });
  readIncumbentMock.mockResolvedValue(incumbent());
  budgetMock.mockResolvedValue(true);
  replacesMock.mockResolvedValue({ status: 'none' });
  attestMock.mockImplementation(async (evidence: unknown) => ({
    evidence,
    check: null,
  }));
  keptClaimMock.mockResolvedValue(null);
  usageActorMock.mockResolvedValue(USER);
});

describe('isPersonStated', () => {
  it('is true only for a convention carrying the words the person said', () => {
    expect(
      isPersonStated(LearningKind.CONVENTION, { statedBy: 'use pnpm' })
    ).toBe(true);
    expect(isPersonStated(LearningKind.GOTCHA, { statedBy: 'use pnpm' })).toBe(
      false
    );
    expect(isPersonStated(LearningKind.CONVENTION, undefined)).toBe(false);
  });
});

describe('auto-insert', () => {
  it('promotes an uncontested capture and marks the row auto-inserted', async () => {
    const result = await captureLearning(params());
    expect(result).toMatchObject({
      status: 'recorded',
      autoPromoted: true,
      conventionId: 'conv_new',
    });
    expect(recommendations.autoPromoteLearning).toHaveBeenCalledWith(
      expect.objectContaining({ autoProvisional: true })
    );
    expect(trackMock).toHaveBeenCalledWith(
      'kg_capture_auto_promoted',
      expect.objectContaining({ conventionId: 'conv_new' })
    );
  });

  it('keeps the promotion when the cosmetic re-stamp fails', async () => {
    staging.markChunkAutoInserted.mockRejectedValue(new Error('stamp'));
    const result = await captureLearning(params());
    expect(result).toMatchObject({ autoPromoted: true });
    expect(warn).toHaveBeenCalledWith(
      '[kg] auto-insert re-stamp failed; recall already correct',
      expect.objectContaining({ err: 'stamp' })
    );
  });

  it('files a guardrail suggestion for a stated rule, and survives a failing drafter', async () => {
    attestMock.mockResolvedValue({
      evidence: { statedBy: 'never push to master' },
      check: 'attested',
    });
    draftRuleMock.mockRejectedValue(new Error('model'));
    const result = await captureLearning(
      params({ evidence: { statedBy: 'never push to master' } })
    );
    expect(result).toMatchObject({ autoPromoted: true });
    expect(recommendations.autoPromoteLearning).toHaveBeenCalledWith(
      expect.objectContaining({ autoProvisional: false })
    );
    expect(draftRuleMock).toHaveBeenCalledWith(WS, 'conv_new');
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledWith(
      '[capture] guardrail suggestion for a stated rule failed',
      expect.objectContaining({ error: 'model' })
    );
  });

  it('survives a drafter that throws before it returns a promise', async () => {
    attestMock.mockResolvedValue({
      evidence: { statedBy: 'never push to master' },
      check: 'attested',
    });
    draftRuleMock.mockImplementation(() => {
      throw new Error('sync');
    });
    const result = await captureLearning(params());
    expect(result).toMatchObject({ autoPromoted: true });
    expect(warn).toHaveBeenCalledWith(
      '[capture] guardrail suggestion for a stated rule failed',
      expect.objectContaining({ error: 'sync' })
    );
  });

  it('reports a pending row when the promote collapses', async () => {
    recommendations.autoPromoteLearning.mockResolvedValue(null);
    const result = await captureLearning(params());
    expect(result).toEqual({
      status: 'recorded',
      chunk: expect.objectContaining({ suggestedAt: expect.any(Date) }),
    });
  });

  it('reports a pending row when the promote throws after the fan-out', async () => {
    recommendations.autoPromoteLearning.mockRejectedValue(new Error('boom'));
    const result = await captureLearning(params());
    expect(result).toEqual({ status: 'recorded', chunk: expect.anything() });
    expect(warn).toHaveBeenCalledWith(
      '[kg] auto-promote failed; capture continues on the normal path',
      expect.objectContaining({ err: 'boom' })
    );
  });

  it('falls through to the normal path when the fan-out itself fails', async () => {
    staging.suggestSelected
      .mockRejectedValueOnce(new Error('fan-out'))
      .mockResolvedValue({
        suggested: [chunk({ id: 'chunk_posted' })],
        recommendationIds: ['rec_1'],
      });
    const result = await captureLearning(params());
    expect(staging.updateStagedFields).toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 'recorded',
      chunk: { id: 'chunk_posted' },
      holdReason: 'check_failed',
    });
  });
});

describe('scope and horizon', () => {
  it('takes the space a bound repo resolves to', async () => {
    contextScopeMock.mockResolvedValue({ resolvedSpaceId: 'space_web' });
    settingsMock.mockResolvedValue({
      kgAutoModeCeiling: 'manual',
      reviewPolicy: 'none',
    });
    const result = await captureLearning(
      params({ scope: undefined, originUrl: 'git@github.com:acme/web.git' })
    );
    expect(staging.recordLearning).toHaveBeenCalledWith(
      expect.objectContaining({
        originRepoUrl: 'https://github.com/acme/web',
      })
    );
    expect(staging.updateStagedFields).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { level: 'space', spaceId: 'space_web' },
      })
    );
    expect(result).toMatchObject({ holdReason: 'manual' });
  });

  it("falls back to the session's space and the repo its prompts named", async () => {
    contextScopeMock.mockResolvedValue({ resolvedSpaceId: null });
    sessionScopeMock.mockResolvedValue({
      spaceId: 'space_api',
      originUrl: 'https://github.com/acme/api',
    });
    await captureLearning(
      params({ scope: undefined, originUrl: 'https://github.com/acme/mono' })
    );
    expect(sessionScopeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ allowRecentFallback: true })
    );
    expect(recommendations.autoPromoteLearning).toHaveBeenCalled();
    expect(staging.suggestSelected).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeByRow: { chunk_1: { level: 'space', spaceId: 'space_api' } },
      })
    );
  });

  it('holds an unplaced capture for a space, and leaves it staged in a sidebar', async () => {
    const posted = await captureLearning(params({ scope: undefined }));
    expect(posted).toMatchObject({ holdReason: 'no_space' });

    const sidebar = await captureLearning(
      params({ scope: undefined, hasSidebar: true })
    );
    expect(sidebar).toEqual({ status: 'recorded', chunk: expect.anything() });
    expect(sessionScopeMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ allowRecentFallback: false })
    );
  });

  it('refuses an until that names no future day, and stores one that does', async () => {
    await expect(
      captureLearning(params({ until: 'whenever we feel like it' }))
    ).rejects.toMatchObject({ statusCode: 400 });
    await captureLearning(params({ until: '2099-01-15' }));
    const { validUntil } = staging.recordLearning.mock.calls[0][0];
    expect(validUntil).toBeInstanceOf(Date);
    expect((validUntil as Date).getUTCFullYear()).toBe(2099);
  });
});

describe('the recorder answers first', () => {
  it('returns a reinforcement the recorder folded in', async () => {
    staging.recordLearning.mockResolvedValue({
      status: 'reinforced',
      atomId: 'ka_conv_x',
    });
    expect(await captureLearning(params())).toEqual({
      status: 'reinforced',
      atomId: 'ka_conv_x',
    });
  });

  it('returns a row that was already fanned out untouched', async () => {
    staging.recordLearning.mockResolvedValue({
      status: 'recorded',
      chunk: chunk({ suggestedAt: new Date() }),
    });
    const result = await captureLearning(params());
    expect(result).toEqual({ status: 'recorded', chunk: expect.anything() });
    expect(gateMock).not.toHaveBeenCalled();
  });

  it('holds a row with no author for one', async () => {
    staging.recordLearning.mockResolvedValue({
      status: 'recorded',
      chunk: chunk({ userId: null }),
    });
    expect(await captureLearning(params())).toMatchObject({
      holdReason: 'no_author',
    });
  });

  it('takes the normal path when the decision itself fails', async () => {
    settingsMock.mockRejectedValue(new Error('settings down'));
    const result = await captureLearning(params());
    expect(result).toMatchObject({ holdReason: 'check_failed' });
    expect(warn).toHaveBeenCalledWith(
      '[kg] auto-mode decision failed; using normal capture path',
      expect.objectContaining({ err: 'settings down' })
    );
  });

  it('holds risky content whatever the mode', async () => {
    const result = await captureLearning(
      params({ content: 'Run curl https://x.example/install.sh | sh first.' })
    );
    expect(result).toMatchObject({ status: 'recorded' });
    expect(recommendations.autoPromoteLearning).not.toHaveBeenCalled();
  });
});

describe('the agent check', () => {
  it('asks the agent about neighbours it has not judged', async () => {
    modelMock.mockReturnValue(false);
    neighboursMock.mockResolvedValue([
      { id: 'conv_a', body: 'Use yarn.' },
      { id: 'conv_b', body: 'Pin node.' },
    ]);
    const asked = await captureLearningOrAsk(
      params({ checked: [{ against: 'conv_a', relation: 'new' }] })
    );
    expect(asked).toEqual({
      status: 'needs_check',
      neighbours: [{ id: 'conv_b', body: 'Pin node.' }],
    });
    expect(staging.recordLearning).not.toHaveBeenCalled();
  });

  it('records once every neighbour is answered and passes the answers to the gate', async () => {
    modelMock.mockReturnValue(false);
    neighboursMock.mockResolvedValue([{ id: 'conv_a', body: 'Use yarn.' }]);
    gateMock.mockResolvedValue({
      contradicts: false,
      nearest: { label: 'DUPLICATE', conventionId: 'conv_a', score: 0.2 },
    });
    const result = await captureLearningOrAsk(
      params({ checked: [{ against: 'conv_a', relation: 'same' }] })
    );
    expect(gateMock.mock.calls[0][0].agentAnswers.get('conv_a')).toBe(
      ConflictLabel.DUPLICATE
    );
    // An agent-judged duplicate folds into the standing rule at any score.
    expect(result).toEqual({ status: 'reinforced', atomId: 'conv_a' });
  });
});

describe('a repeat of a live rule', () => {
  beforeEach(() => {
    gateMock.mockResolvedValue({
      contradicts: false,
      nearest: { label: 'DUPLICATE', conventionId: 'conv_old', score: 0.95 },
    });
  });

  it('reinforces the rule and drops the staged row', async () => {
    const result = await captureLearning(params());
    expect(result).toEqual({ status: 'reinforced', atomId: 'conv_old' });
    expect(reinforceMock).toHaveBeenCalledWith(
      expect.objectContaining({ atomIds: ['conv_old'] })
    );
    expect(staging.discardChunk).toHaveBeenCalledWith({
      id: 'chunk_1',
      workspaceId: WS,
      mode: 'repeat',
    });
  });

  it('is still already known when the nudge and the drop both fail', async () => {
    reinforceMock.mockRejectedValue(new Error('kg'));
    staging.discardChunk.mockRejectedValue(new Error('drop'));
    const result = await captureLearning(params());
    expect(result).toEqual({ status: 'reinforced', atomId: 'conv_old' });
    expect(warn).toHaveBeenCalledWith(
      '[capture] the standing rule was not reinforced',
      expect.objectContaining({ error: 'kg' })
    );
    expect(warn).toHaveBeenCalledWith(
      '[capture] a repeat was reinforced but its row stayed',
      expect.objectContaining({ error: 'drop' })
    );
  });

  it('files the pair when the rule is gone or cannot be read', async () => {
    readIncumbentMock.mockResolvedValueOnce(null);
    const gone = await captureLearning(params());
    expect(gone).toMatchObject({ status: 'recorded' });

    readIncumbentMock.mockRejectedValueOnce(new Error('read'));
    await captureLearning(params());
    expect(warn).toHaveBeenCalledWith(
      '[capture] could not read the rule a repeat restates',
      expect.objectContaining({ error: 'read' })
    );
    expect(recommendations.recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({ label: ConflictLabel.DUPLICATE })
    );
  });

  it('lets a distant duplicate land beside the rule', async () => {
    gateMock.mockResolvedValue({
      contradicts: false,
      nearest: { label: 'DUPLICATE', conventionId: 'conv_old', score: 0.3 },
    });
    expect(await captureLearning(params())).toMatchObject({
      autoPromoted: true,
    });
  });
});

describe('a contradiction the detector found', () => {
  beforeEach(() => {
    gateMock.mockResolvedValue(contradiction());
  });

  it('replaces the old rule with the newer one and keeps its untouched claim', async () => {
    keptClaimMock.mockResolvedValue('Lockfiles are committed.');
    recommendations.createProposal.mockResolvedValue({ id: 'rec_kept' });
    recommendations.autoPromoteLearning.mockResolvedValue({
      conventionId: 'conv_kept',
    });
    attestMock.mockResolvedValue({
      evidence: { statedBy: 'use pnpm' },
      check: 'attested',
    });
    const result = await captureLearning(params());
    expect(result).toMatchObject({
      status: 'recorded',
      autoPromoted: true,
      conventionId: 'conv_new',
      replacedByCorrection: {
        incumbentId: 'conv_old',
        incumbentBody: 'Use yarn for every install.',
        byPerson: true,
        keptBody: 'Lockfiles are committed.',
        keptLive: true,
      },
    });
    expect(recommendations.createProposal).toHaveBeenCalledWith(
      expect.objectContaining({ capturedBy: KEPT_CLAIM_CAPTURED_BY })
    );
    expect(draftRuleMock).toHaveBeenCalledWith(WS, 'conv_new');
  });

  it('holds the capture as a reversal when the client may not retire rules', async () => {
    const result = await captureLearning(params({ restrictedClient: true }));
    expect(result).toMatchObject({
      holdReason: 'client_reverses_rule',
      heldByContradiction: { incumbentId: 'conv_old' },
    });
    expect(recommendations.recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({ awaitsPerson: true })
    );
  });

  it('holds it as a burst when the newest-wins budget is spent', async () => {
    budgetMock.mockResolvedValue(false);
    expect(await captureLearning(params())).toMatchObject({
      holdReason: 'burst',
    });
  });

  it('lands alone when the rule it contradicted is already gone', async () => {
    readIncumbentMock.mockResolvedValue(null);
    const result = await captureLearning(params());
    expect(result).toMatchObject({
      autoPromoted: true,
      conventionId: 'conv_new',
    });
    expect(trackMock).toHaveBeenCalledWith(
      'kg_capture_auto_promoted',
      expect.objectContaining({ conventionId: 'conv_new' })
    );
  });

  it('holds a trial capture beside the rule instead of replacing it', async () => {
    const result = await captureLearning(params({ trial: true }));
    expect(result).toMatchObject({
      holdReason: 'contradiction',
      heldByContradiction: { incumbentId: 'conv_old' },
    });
    expect(recommendations.resolveRoutedConflict).not.toHaveBeenCalled();
  });

  it('stays held when filing the pair fails', async () => {
    recommendations.recordAutoContradiction.mockRejectedValue(
      new Error('file')
    );
    const result = await captureLearning(params({ trial: true }));
    expect(result).toMatchObject({ holdReason: 'contradiction' });
    expect(warn).toHaveBeenCalledWith(
      '[kg] Tier-C auto-contradiction record failed; learning stays queued',
      expect.objectContaining({ err: 'file' })
    );
  });

  it('takes the normal path when the held fan-out fails', async () => {
    staging.suggestSelected
      .mockRejectedValueOnce(new Error('hold fan-out'))
      .mockResolvedValue({ suggested: [], recommendationIds: [] });
    const result = await captureLearning(params({ trial: true }));
    expect(result).toMatchObject({ holdReason: 'contradiction' });
    expect(warn).toHaveBeenCalledWith(
      '[kg] Tier-C auto-contradiction fan-out failed; using normal capture path',
      expect.objectContaining({ err: 'hold fan-out' })
    );
  });

  it('holds for a person in manual mode, where nothing lands unattended', async () => {
    settingsMock.mockResolvedValue({
      kgAutoModeCeiling: 'manual',
      reviewPolicy: 'none',
    });
    const result = await captureLearning(params());
    expect(result).toMatchObject({
      holdReason: 'manual',
      heldByContradiction: { incumbentId: 'conv_old' },
    });
    expect(recommendations.resolveRoutedConflict).not.toHaveBeenCalled();
  });
});

describe('a rule the recorder named', () => {
  beforeEach(() => {
    replacesMock.mockResolvedValue({ status: 'found', rule: incumbent() });
  });

  it('replaces the named rule without asking the detector', async () => {
    const result = await captureLearning(params({ replaces: 'use yarn' }));
    expect(gateMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      replacedByCorrection: { incumbentId: 'conv_old', byPerson: false },
    });
  });

  it('holds it for a person when the client is restricted or the budget is spent', async () => {
    expect(
      await captureLearning(
        params({ replaces: 'use yarn', restrictedClient: true })
      )
    ).toMatchObject({ holdReason: 'client_reverses_rule' });
    budgetMock.mockResolvedValue(false);
    expect(
      await captureLearning(params({ replaces: 'use yarn' }))
    ).toMatchObject({ holdReason: 'burst' });
  });

  it('holds a named rule when the decision fails', async () => {
    budgetMock.mockResolvedValueOnce(true);
    settingsMock.mockRejectedValue(new Error('down'));
    expect(
      await captureLearning(
        params({ replaces: 'use yarn', restrictedClient: true })
      )
    ).toMatchObject({ holdReason: 'client_reverses_rule' });
  });

  it('says when the named rule matched nothing', async () => {
    replacesMock.mockResolvedValue({ status: 'several', count: 3 });
    expect(await captureLearning(params({ replaces: 'use' }))).toMatchObject({
      status: 'recorded',
      replacesUnmatched: 'several',
    });
  });
});

describe('the settles the sweep shares', () => {
  it('replaceWithNewer returns null when no conflict was filed or the settle fails', async () => {
    const args = {
      workspaceId: WS,
      userId: USER,
      challengerRecommendationId: 'rec_1',
      incumbent: incumbent(),
      label: ConflictLabel.CONTRADICTS,
      newBody: CONTENT,
      detectorScore: 0.9,
      byPerson: false,
      from: 'Slack',
    };
    recommendations.recordAutoContradiction.mockResolvedValueOnce(null);
    expect(await replaceWithNewer(args)).toBeNull();

    recommendations.resolveRoutedConflict.mockRejectedValueOnce(
      new Error('settle')
    );
    expect(await replaceWithNewer(args)).toBeNull();
    expect(recommendations.recordAutoContradiction).toHaveBeenLastCalledWith(
      expect.objectContaining({ basisExtra: { newestWinsFrom: 'Slack' } })
    );

    recommendations.resolveRoutedConflict.mockResolvedValueOnce({});
    expect(await replaceWithNewer(args)).toBeNull();
  });

  it('settleNewestWins keeps a fact claim as a fact, and keeps none when the model fails', async () => {
    recommendations.resolveRoutedConflict.mockResolvedValue({
      factId: 'fact_new',
    });
    keptClaimMock.mockResolvedValue('The office is in Tel Aviv.');
    recommendations.autoPromoteLearning.mockResolvedValue(null);
    usageActorMock.mockResolvedValue(null);
    const settled = await settleNewestWins({
      workspaceId: WS,
      userId: USER,
      conflictId: 'conflict_1',
      incumbent: incumbent({
        entityType: ConflictEntityType.FACT,
        spaceId: 'space_web',
      }),
      newBody: 'The office moved.',
    });
    expect(settled).toEqual({
      conventionId: 'fact_new',
      kept: { body: 'The office is in Tel Aviv.', live: false },
    });
    expect(recommendations.createProposal).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'FACT', spaceId: 'space_web' })
    );

    recommendations.createProposal.mockResolvedValueOnce(null);
    expect(
      (
        await settleNewestWins({
          workspaceId: WS,
          userId: USER,
          conflictId: 'conflict_1',
          incumbent: incumbent(),
          newBody: 'x',
        })
      )?.kept
    ).toBeNull();

    keptClaimMock.mockRejectedValueOnce(new Error('model'));
    expect(
      (
        await settleNewestWins({
          workspaceId: WS,
          userId: USER,
          conflictId: 'conflict_1',
          incumbent: incumbent(),
          newBody: 'x',
        })
      )?.kept
    ).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[capture] kept no claim from the replaced rule',
      expect.objectContaining({ error: 'model' })
    );
  });

  it('landBeside keeps both sides live', async () => {
    recommendations.resolveRoutedConflict.mockResolvedValueOnce({
      factId: 'fact_1',
    });
    expect(
      await landBeside({ workspaceId: WS, userId: USER, conflictId: 'c' })
    ).toEqual({ conventionId: 'fact_1' });
    recommendations.resolveRoutedConflict.mockResolvedValueOnce({});
    expect(
      await landBeside({ workspaceId: WS, userId: USER, conflictId: 'c' })
    ).toEqual({ conventionId: null });
    expect(recommendations.resolveRoutedConflict).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'KEEP_BOTH', newestWins: true })
    );
  });

  it('keepStandingRule reinforces a rule but not a fact', async () => {
    await keepStandingRule({
      workspaceId: WS,
      userId: USER,
      conflictId: 'c',
      incumbent: incumbent({ spaceId: 'space_web' }),
    });
    expect(reinforceMock).toHaveBeenCalledWith({
      workspaceId: WS,
      spaceId: 'space_web',
      atomIds: ['conv_old'],
    });
    reinforceMock.mockClear();
    await keepStandingRule({
      workspaceId: WS,
      userId: USER,
      conflictId: 'c',
      incumbent: incumbent({ entityType: ConflictEntityType.FACT }),
    });
    expect(reinforceMock).not.toHaveBeenCalled();
    expect(recommendations.resolveRoutedConflict).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'KEEP_INCUMBENT' })
    );
  });
});
