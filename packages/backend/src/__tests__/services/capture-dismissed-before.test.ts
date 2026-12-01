/**
 * A reviewer's dismiss is remembered
 * at capture time.
 *
 * Before this, a dismissed learning was re-proposed by every later session
 * that recorded it: `createProposal` refused a suppressed hash, but nothing
 * wrote `suppressedAt`, and even once it did the refusal would have left a
 * staged row stamped with no recommendation. The capture path now asks first
 * and stages nothing, and the answer is a distinct status the tools render
 * instead of a `#ref` that does not exist. The lookup is fail-open: a throw
 * costs nothing but the memory of the dismiss, never the capture.
 */
const resolveContradictsLiveAtomMock = jest.fn();
const isEntitledMock = jest.fn();
jest.mock('@/services/contradiction-gate', () => ({
  __esModule: true,
  resolveContradictsLiveAtom: (...args: unknown[]) =>
    resolveContradictsLiveAtomMock(...args),
  isContradictionDetectorEntitled: (...args: unknown[]) =>
    isEntitledMock(...args),
}));

const recordLearningMock = jest.fn();
const suggestSelectedMock = jest.fn();
const markChunkAutoInsertedMock = jest.fn();
const updateStagedFieldsMock = jest.fn();
const autoPromoteLearningMock = jest.fn();
const recordAutoContradictionMock = jest.fn();
const findSuppressedByBodyMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  __esModule: true,
  serviceRegistry: {
    getStagingService: () => ({
      recordLearning: (...args: unknown[]) => recordLearningMock(...args),
      suggestSelected: (...args: unknown[]) => suggestSelectedMock(...args),
      markChunkAutoInserted: (...args: unknown[]) =>
        markChunkAutoInsertedMock(...args),
      updateStagedFields: (...args: unknown[]) =>
        updateStagedFieldsMock(...args),
    }),
    getRecommendationService: () => ({
      autoPromoteLearning: (...args: unknown[]) =>
        autoPromoteLearningMock(...args),
      recordAutoContradiction: (...args: unknown[]) =>
        recordAutoContradictionMock(...args),
      findSuppressedByBody: (...args: unknown[]) =>
        findSuppressedByBodyMock(...args),
    }),
  },
}));

const getCaptureSettingsMock = jest.fn();
jest.mock('@/services/workspace-agent-governance.service', () => ({
  __esModule: true,
  WorkspaceAgentGovernanceService: class {
    getCaptureSettings = (...args: unknown[]) =>
      getCaptureSettingsMock(...args);
  },
}));

const resolveContextScopeMock = jest.fn();
jest.mock('@/services/context-scope-resolver', () => ({
  __esModule: true,
  assertSpacesInWorkspace: jest.fn().mockResolvedValue(undefined),
  resolveContextScope: (...args: unknown[]) => resolveContextScopeMock(...args),
}));

const resolveSessionCaptureScopeMock = jest.fn();
jest.mock('@/services/session-retrieval-log.service', () => ({
  __esModule: true,
  resolveSessionCaptureScope: (...args: unknown[]) =>
    resolveSessionCaptureScopeMock(...args),
}));

const trackKgEventMock = jest.fn();
jest.mock('@/lib/utils/kg-telemetry', () => ({
  __esModule: true,
  trackKgEvent: (...args: unknown[]) => trackKgEventMock(...args),
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { LearningKind } from '@prisma/client';

import { MAX_LEARNING_BODY_CHARS } from '@/lib/constants/learning-body';
import logger from '@/lib/utils/logger';
import { captureLearning } from '@/services/learning-capture.service';

const CONTENT = 'Use pnpm, never npm, in this repo.';
const CHUNK = {
  id: 'chunk_1',
  workspaceId: 'ws_1',
  userId: 'user_1',
  suggestedAt: null,
  content: CONTENT,
};

beforeEach(() => {
  jest.clearAllMocks();
  findSuppressedByBodyMock.mockResolvedValue(null);
  recordLearningMock.mockResolvedValue({ status: 'recorded', chunk: CHUNK });
  suggestSelectedMock.mockResolvedValue({
    suggested: [{ ...CHUNK, suggestedAt: new Date() }],
    recommendationIds: ['rec_1'],
  });
  markChunkAutoInsertedMock.mockResolvedValue({ ...CHUNK });
  updateStagedFieldsMock.mockResolvedValue({ ...CHUNK });
  autoPromoteLearningMock.mockResolvedValue({ conventionId: 'conv_new' });
  getCaptureSettingsMock.mockResolvedValue({
    kgAutoModeCeiling: 'manual',
    reviewPolicy: 'none',
  });
  resolveContradictsLiveAtomMock.mockResolvedValue({ contradicts: false });
  isEntitledMock.mockResolvedValue(true);
  resolveSessionCaptureScopeMock.mockResolvedValue({ spaceId: null });
  resolveContextScopeMock.mockResolvedValue({
    resolvedSpaceId: null,
    resolutionSource: 'none',
    resolvedRepoBindingId: null,
  });
});

const capture = (content: string = CONTENT) =>
  captureLearning({
    workspaceId: 'ws_1',
    userId: 'user_1',
    sessionId: 'sess_1',
    kind: LearningKind.CONVENTION,
    content,
    hasSidebar: false,
    scope: { level: 'workspace' },
  });

describe('captureLearning - a dismissed body is not re-proposed', () => {
  it('returns dismissed_before and stages nothing', async () => {
    const dismissedAt = new Date('2026-09-10T12:00:00.000Z');
    findSuppressedByBodyMock.mockResolvedValue({
      id: 'rec_dismissed',
      suppressedAt: dismissedAt,
    });

    const result = await capture();

    expect(result).toEqual({
      status: 'dismissed_before',
      recommendationId: 'rec_dismissed',
      dismissedAt: dismissedAt.toISOString(),
    });
    expect(recordLearningMock).not.toHaveBeenCalled();
    expect(suggestSelectedMock).not.toHaveBeenCalled();
    expect(trackKgEventMock).toHaveBeenCalledWith(
      'kg_capture_dismissed_before',
      {
        workspaceId: 'ws_1',
        kind: 'CONVENTION',
        recommendationId: 'rec_dismissed',
      }
    );
  });

  it('asks with the same cut the fan-out sends, so a long learning matches its own earlier copy', async () => {
    const long = 'x'.repeat(MAX_LEARNING_BODY_CHARS + 500);

    await capture(long);

    expect(findSuppressedByBodyMock).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      body: long.slice(0, MAX_LEARNING_BODY_CHARS),
    });
  });

  it('a lookup that throws costs nothing but the memory: the capture proceeds', async () => {
    findSuppressedByBodyMock.mockRejectedValue(new Error('db away'));

    const result = await capture();

    expect(result).toMatchObject({ status: 'recorded' });
    expect(recordLearningMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      '[capture] dismissed-before lookup failed (fail-open)',
      expect.objectContaining({ error: 'db away' })
    );
  });

  it('captures a body nobody dismissed', async () => {
    const result = await capture();

    expect(result).toMatchObject({ status: 'recorded' });
    expect(recordLearningMock).toHaveBeenCalledTimes(1);
  });
});
