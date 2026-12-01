const detectContradictsLiveAtomMock = jest.fn();
const examineSensorPoolMock = jest.fn();
const examineFactSensorPoolMock = jest.fn();
const detectContradictedFactMock = jest.fn();
const findContradictingActiveConventionsMock = jest.fn();
const conflictCheckMock = jest.fn();

jest.mock('@/services/usage-limits', () => ({
  __esModule: true,
  editionLimits: () => {
    const { NO_CAPS, NO_LIMITS } = jest.requireActual<
      typeof import('@/services/usage-limits')
    >('@/services/usage-limits');
    return {
      ...NO_LIMITS,
      caps: async (...args: unknown[]) => ({
        ...NO_CAPS,
        conflictCheck: await conflictCheckMock(...args),
      }),
    };
  },
}));

jest.mock('@/services/service-registry', () => ({
  __esModule: true,
  serviceRegistry: {
    getContradictionService: () => ({
      detectContradictsLiveAtom: (...args: unknown[]) =>
        detectContradictsLiveAtomMock(...args),
      examineSensorPool: (...args: unknown[]) => examineSensorPoolMock(...args),
      examineFactSensorPool: (...args: unknown[]) =>
        examineFactSensorPoolMock(...args),
      detectContradictedFact: (...args: unknown[]) =>
        detectContradictedFactMock(...args),
    }),
    getRecommendationService: () => ({
      findContradictingActiveConventions: (...args: unknown[]) =>
        findContradictingActiveConventionsMock(...args),
    }),
  },
}));

const recordCaptureExaminationsMock = jest.fn();
jest.mock('@/services/reality-check.service', () => ({
  __esModule: true,
  recordCaptureExaminations: (...args: unknown[]) =>
    recordCaptureExaminationsMock(...args),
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

import { isProviderAvailable } from '@harbor/ai';
import {
  ConflictLabel,
  ContextScopeLevel,
  ConventionCategory,
} from '@prisma/client';

import {
  observeSensorSweep,
  type SensorSweepOutcome,
} from '@/lib/kg/sensor-sweep-outcome';
import { resolveContradictsLiveAtom } from '@/services/contradiction-gate';

beforeEach(() => {
  detectContradictsLiveAtomMock.mockReset();
  examineSensorPoolMock.mockReset().mockResolvedValue([]);
  examineFactSensorPoolMock.mockReset().mockResolvedValue([]);
  detectContradictedFactMock.mockReset().mockResolvedValue({ examined: [] });
  findContradictingActiveConventionsMock.mockReset();
  recordCaptureExaminationsMock.mockReset().mockResolvedValue({ written: 0 });
  // Default: the `conflictCheck` cap is off, so a connector item takes the
  // lexical near-dupe check; a capture always takes the semantic detector.
  conflictCheckMock.mockReset().mockResolvedValue(false);
});

/** The connector inlet: with the `conflictCheck` cap off it takes the lexical check. */
const CONNECTOR_ITEM = {
  label: 'an item ingested from the slack connector',
  ref: 'https://example.slack.com/archives/C1/p1',
  kind: 'connector_item' as const,
};

describe('resolveContradictsLiveAtom: tier gate', () => {
  it('routes to the SEMANTIC detector with the `conflictCheck` cap on and skips the lexical check', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'c9', body: 'Refunds are issued to store credit' },
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds go to the original card',
      category: ConventionCategory.OTHER,
    });

    expect(result.contradicts).toBe(true);
    expect(result.incumbent).toEqual({
      id: 'c9',
      body: 'Refunds are issued to store credit',
      entityType: 'CONVENTION',
    });
    expect(detectContradictsLiveAtomMock).toHaveBeenCalledTimes(1);
    expect(findContradictingActiveConventionsMock).not.toHaveBeenCalled();
  });

  it('routes a call with no source to the SEMANTIC detector with the cap on', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'c9', body: 'Refunds are issued to store credit' },
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds go to the original card',
      category: ConventionCategory.OTHER,
    });

    expect(result.contradicts).toBe(true);
    expect(detectContradictsLiveAtomMock).toHaveBeenCalledTimes(1);
    expect(findContradictingActiveConventionsMock).not.toHaveBeenCalled();
  });

  it('semantic detector returning contradicts:false does not flag', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({ contradicts: false });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
    });

    expect(result.contradicts).toBe(false);
    expect(result.incumbent).toBeUndefined();
    expect(findContradictingActiveConventionsMock).not.toHaveBeenCalled();
  });

  it('hands the detector a WORKSPACE scope target and the caller category', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({ contradicts: false });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds are issued to store credit',
      category: ConventionCategory.OTHER,
    });

    const arg = detectContradictsLiveAtomMock.mock.calls[0][0];
    expect(arg.target.scopeLevel).toBe('WORKSPACE');
    expect(arg.category).toBe(ConventionCategory.OTHER);
  });

  it('hands the detector the Space a caller names, so a Space capture meets only its own Space', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({ contradicts: false });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds are issued to store credit',
      category: ConventionCategory.OTHER,
      target: { scopeLevel: ContextScopeLevel.PROJECT, spaceId: 'proj_1' },
    });

    expect(detectContradictsLiveAtomMock.mock.calls[0][0].target).toEqual({
      scopeLevel: 'PROJECT',
      spaceId: 'proj_1',
    });
  });

  it('forwards the detector score on the SEMANTIC path (persisted as AtomConflict.score)', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'c9', body: 'Refunds are issued to store credit' },
      score: 0.7,
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds go to the original card',
      category: ConventionCategory.OTHER,
    });

    expect(result.contradicts).toBe(true);
    // The stage-1 similarity of the winning candidate is threaded through for the
    // auto-record seam to persist as AtomConflict.score (detector-quality eval).
    expect(result.score).toBe(0.7);
  });

  it('takes the SEMANTIC detector for a capture with the cap off, and hands back the incumbent', async () => {
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'c9', body: 'Refunds are issued to store credit' },
      examined: [],
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds go to the original card',
      category: ConventionCategory.OTHER,
      realitySource: {
        label: 'a learning an agent session recorded',
        ref: 's1',
      },
    });

    expect(result.contradicts).toBe(true);
    expect(result.incumbent).toEqual({
      id: 'c9',
      body: 'Refunds are issued to store credit',
      entityType: 'CONVENTION',
    });
    expect(detectContradictsLiveAtomMock).toHaveBeenCalledTimes(1);
    expect(findContradictingActiveConventionsMock).not.toHaveBeenCalled();
  });

  it('treats a call that names no source as the capture inlet (semantic with the cap off)', async () => {
    detectContradictsLiveAtomMock.mockResolvedValue({ contradicts: false });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds go to the original card',
      category: null,
    });

    expect(detectContradictsLiveAtomMock).toHaveBeenCalledTimes(1);
    expect(findContradictingActiveConventionsMock).not.toHaveBeenCalled();
  });
});

// ── The corroboration half of the pipe ────────────────────────────────
describe('resolveContradictsLiveAtom: recording what reality said', () => {
  const REALITY_SOURCE = {
    label: 'a learning an agent session recorded',
    ref: 'sess_9',
  };

  it('records the examined set as CORROBORATION when nothing contradicts', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [
        { conventionId: 'conv_1', contradicted: false },
        { conventionId: 'conv_2', contradicted: false },
      ],
    });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(recordCaptureExaminationsMock).toHaveBeenCalledTimes(1);
    const arg = recordCaptureExaminationsMock.mock.calls[0][0];
    expect(arg.examined).toEqual([
      { atomId: 'ka_conv_conv_1', contradicted: false },
      { atomId: 'ka_conv_conv_2', contradicted: false },
    ]);
    expect(arg.signalRef).toBe('sess_9');
    // A caller that names no class is a capture. Asserted as `undefined` rather
    // than as the string: the default belongs to the recorder, and pinning it
    // here would let the gate quietly own a decision made one file over.
    expect(arg.signalKind).toBeUndefined();
  });

  it('forwards the signal CLASS the caller declared', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [{ conventionId: 'conv_1', contradicted: false }],
    });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'the channel says otherwise',
      category: null,
      realitySource: {
        label: 'an item ingested from the slack connector',
        ref: 'https://slack.example/p1',
        kind: 'connector_item',
      },
    });

    expect(recordCaptureExaminationsMock.mock.calls[0][0].signalKind).toBe(
      'connector_item'
    );
  });

  it('records the contradicted incumbent too, on the same call', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'conv_2', body: 'old rule' },
      examined: [
        { conventionId: 'conv_1', contradicted: false },
        { conventionId: 'conv_2', contradicted: true },
      ],
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'the new truth',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(true);
    expect(recordCaptureExaminationsMock.mock.calls[0][0].examined).toEqual([
      { atomId: 'ka_conv_conv_1', contradicted: false },
      { atomId: 'ka_conv_conv_2', contradicted: true },
    ]);
  });

  it('records NOTHING when the caller named no reality source', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [{ conventionId: 'conv_1', contradicted: false }],
    });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
    });

    expect(recordCaptureExaminationsMock).not.toHaveBeenCalled();
  });

  // With the `conflictCheck` cap off, the lexical fallback has no examined set at all.
  // Its coverage is honestly `unchecked`, never falsely clean.

  it('a recording failure never changes the admission verdict', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'conv_2', body: 'old rule' },
      examined: [{ conventionId: 'conv_2', contradicted: true }],
    });
    recordCaptureExaminationsMock.mockRejectedValue(new Error('db down'));

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'the new truth',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    // A measurement must never be able to fail an admission decision.
    expect(result.contradicts).toBe(true);
    expect(result.incumbent).toEqual({
      id: 'conv_2',
      body: 'old rule',
      entityType: 'CONVENTION',
    });
  });
});

describe('resolveContradictsLiveAtom: the sensor sweep', () => {
  const REALITY_SOURCE = {
    label: 'a learning an agent session recorded',
    ref: 'sess_9',
  };

  it('hands the sweep the ids admission already classified', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [
        { conventionId: 'conv_1', contradicted: false },
        { conventionId: 'conv_2', contradicted: false },
      ],
    });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(examineSensorPoolMock).toHaveBeenCalledTimes(1);
    const [, opts] = examineSensorPoolMock.mock.calls[0];
    expect([...opts.alreadyExamined].sort()).toEqual(['conv_1', 'conv_2']);
  });

  it('records what the sweep examined, keyed through the atom derivation', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [{ conventionId: 'conv_1', contradicted: false }],
    });
    examineSensorPoolMock.mockResolvedValue([
      { conventionId: 'stale_7', contradicted: true },
    ]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    // Two recordings: the admission pass's examined set, then the sweep's.
    expect(recordCaptureExaminationsMock).toHaveBeenCalledTimes(2);
    expect(recordCaptureExaminationsMock.mock.calls[1][0].examined).toEqual([
      { atomId: 'ka_conv_stale_7', contradicted: true },
    ]);
  });

  it('a CONTRADICTS found by the sweep does not change what was admitted', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [{ conventionId: 'conv_1', contradicted: false }],
    });
    examineSensorPoolMock.mockResolvedValue([
      { conventionId: 'stale_7', contradicted: true },
    ]);

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(false);
    expect(result.incumbent).toBeUndefined();
  });

  // A measurement must never be able to fail a decision. Asserted
  // rather than assumed, because the containment is the only thing standing
  // between a flaky classifier and a capture path that 500s.
  it('survives a sweep that throws, and still answers the admission question', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'conv_1', body: 'the old rule' },
      score: 0.9,
      examined: [{ conventionId: 'conv_1', contradicted: true }],
    });
    examineSensorPoolMock.mockRejectedValue(new Error('classifier down'));

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(true);
    expect(result.incumbent).toEqual({
      id: 'conv_1',
      body: 'the old rule',
      entityType: 'CONVENTION',
    });
  });

  it('does not sweep for a caller that is not recording reality at all', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [{ conventionId: 'conv_1', contradicted: false }],
    });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Prefer named exports',
      category: null,
    });

    expect(examineSensorPoolMock).not.toHaveBeenCalled();
  });

  // The sweep writes for the channel it swept: a connector item's verdict stored
  // as `capture_examination` answers the coverage question wrongly, which is the
  // defect the connector signal class built its three-state gate around.
  it('sweeps and records under the caller’s own signal class', async () => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
    });
    examineSensorPoolMock.mockResolvedValue([
      { conventionId: 'stale_7', contradicted: false },
    ]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'the channel says otherwise',
      category: null,
      realitySource: {
        label: 'an item ingested from the slack connector',
        ref: 'https://slack.example/p1',
        kind: 'connector_item',
      },
    });

    const [, opts] = examineSensorPoolMock.mock.calls[0];
    expect(opts.signalKind).toBe('connector_item');
    expect(recordCaptureExaminationsMock.mock.calls[0][0].signalKind).toBe(
      'connector_item'
    );
  });
});

// ── The fact sweep ───────────────────────────────────────────
describe('resolveContradictsLiveAtom: the fact sweep', () => {
  const REALITY_SOURCE = {
    label: 'a learning an agent session recorded',
    ref: 'sess_9',
  };

  beforeEach(() => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
    });
  });

  it('records the facts it examined, keyed through the tmem derivation', async () => {
    examineFactSensorPoolMock.mockResolvedValue([
      { factId: 'tmem_3', contradicted: true },
    ]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    const recorded = recordCaptureExaminationsMock.mock.calls.map(
      (c) => c[0].examined
    );
    expect(recorded).toContainEqual([
      { atomId: 'ka_tmem_tmem_3', contradicted: true },
    ]);
  });

  it('a CONTRADICTS on a fact does not change what was admitted', async () => {
    examineFactSensorPoolMock.mockResolvedValue([
      { factId: 'tmem_3', contradicted: true },
    ]);

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(false);
    expect(result.incumbent).toBeUndefined();
  });

  it('a convention-sweep failure does not cost the fact sweep its coverage', async () => {
    examineSensorPoolMock.mockRejectedValue(new Error('classifier down'));
    examineFactSensorPoolMock.mockResolvedValue([
      { factId: 'tmem_3', contradicted: false },
    ]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(recordCaptureExaminationsMock).toHaveBeenCalledTimes(1);
    expect(recordCaptureExaminationsMock.mock.calls[0][0].examined).toEqual([
      { atomId: 'ka_tmem_tmem_3', contradicted: false },
    ]);
  });

  it('and the reverse: a fact failure does not cost the convention sweep', async () => {
    examineSensorPoolMock.mockResolvedValue([
      { conventionId: 'stale_7', contradicted: false },
    ]);
    examineFactSensorPoolMock.mockRejectedValue(new Error('classifier down'));

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(false);
    expect(recordCaptureExaminationsMock.mock.calls[0][0].examined).toEqual([
      { atomId: 'ka_conv_stale_7', contradicted: false },
    ]);
  });

  it('sweeps facts under the caller’s own signal class', async () => {
    examineFactSensorPoolMock.mockResolvedValue([
      { factId: 'tmem_3', contradicted: false },
    ]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'the channel says otherwise',
      category: null,
      realitySource: {
        label: 'an item ingested from the slack connector',
        ref: 'https://slack.example/p1',
        kind: 'connector_item',
      },
    });

    const [, opts] = examineFactSensorPoolMock.mock.calls[0];
    expect(opts.signalKind).toBe('connector_item');
    expect(recordCaptureExaminationsMock.mock.calls[0][0].signalKind).toBe(
      'connector_item'
    );
  });

  it('does not sweep facts for a caller that is not recording reality', async () => {
    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
    });

    expect(examineFactSensorPoolMock).not.toHaveBeenCalled();
  });
});

describe('resolveContradictsLiveAtom: a capture that reverses a fact', () => {
  const REALITY_SOURCE = {
    label: 'a learning an agent session recorded',
    ref: 'sess_9',
  };

  beforeEach(() => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
    });
  });

  // The defect: a correction of a `[mem]` fact went live beside the fact it
  // reverses, because admission only ever scored rules.
  // MUTATION: drop the fact pass from the gate and it goes red.
  it('holds a capture on the fact it contradicts, and says which table it is in', async () => {
    detectContradictedFactMock.mockResolvedValue({
      incumbent: { id: 'tmem_3', body: 'Stealth ends 2026-11-01', score: 0.66 },
      examined: [{ factId: 'tmem_3', contradicted: true }],
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Stealth is over; we can post about Harbor',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result).toMatchObject({
      contradicts: true,
      incumbent: {
        id: 'tmem_3',
        body: 'Stealth ends 2026-11-01',
        entityType: 'FACT',
      },
      score: 0.66,
    });
  });

  it('asks with the `conflictCheck` cap off too: the capture hold does not need the cap', async () => {
    conflictCheckMock.mockResolvedValue(false);
    detectContradictedFactMock.mockResolvedValue({
      incumbent: { id: 'tmem_3', body: 'Stealth ends 2026-11-01', score: 0.66 },
      examined: [{ factId: 'tmem_3', contradicted: true }],
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Stealth is over',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.incumbent?.entityType).toBe('FACT');
  });

  // One incumbent per capture, and the rule wins the tie: a capture that
  // reverses a rule is held on that rule, and nobody pays for the fact pass.
  it('does not ask the facts when a rule was already contradicted', async () => {
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: true,
      incumbent: { id: 'c9', body: 'Refunds are issued to store credit' },
      examined: [{ conventionId: 'c9', contradicted: true }],
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Refunds go to the original card',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(detectContradictedFactMock).not.toHaveBeenCalled();
    expect(result.incumbent?.entityType).toBe('CONVENTION');
  });

  // A connector item is bulk text: a classify call each to hold nothing.

  it('admits the capture when the fact it was checked against did not contradict', async () => {
    detectContradictedFactMock.mockResolvedValue({
      examined: [{ factId: 'tmem_3', contradicted: false }],
    });

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Stealth ends 2026-11-01, as planned',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(false);
    expect(result.incumbent).toBeUndefined();
  });

  // Classified once: the pair admission classified is recorded as what reality said,
  // and the sweep skips it rather than classify it a second time.
  it('records the fact it classified and hands it to the sweep as already examined', async () => {
    detectContradictedFactMock.mockResolvedValue({
      examined: [{ factId: 'tmem_3', contradicted: false }],
    });

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Stealth ends 2026-11-01, as planned',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(recordCaptureExaminationsMock.mock.calls[0][0].examined).toEqual([
      { atomId: 'ka_tmem_tmem_3', contradicted: false },
    ]);
    const [, opts] = examineFactSensorPoolMock.mock.calls[0];
    expect([...opts.alreadyExamined]).toEqual(['tmem_3']);
  });
});

describe('resolveContradictsLiveAtom: the sweep reports itself', () => {
  const REALITY_SOURCE = {
    label: 'a learning an agent session recorded',
    ref: 'sess_9',
  };
  let seen: SensorSweepOutcome[];
  let stop: () => void;

  beforeEach(() => {
    conflictCheckMock.mockResolvedValue(true);
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
    });
    seen = [];
    stop = observeSensorSweep((o) => seen.push(o));
  });
  afterEach(() => stop());

  it('reports both arms with what each examined when the sweep runs clean', async () => {
    examineSensorPoolMock.mockResolvedValue([
      { conventionId: 'stale_7', contradicted: false },
    ]);
    examineFactSensorPoolMock.mockResolvedValue([
      { factId: 'tmem_3', contradicted: true },
    ]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(seen).toEqual([
      { arm: 'convention', workspaceId: 'ws_1', examined: 1, error: null },
      { arm: 'fact', workspaceId: 'ws_1', examined: 1, error: null },
    ]);
  });

  it('reports an arm that THREW, and the sibling arm still reports clean', async () => {
    examineSensorPoolMock.mockResolvedValue([]);
    examineFactSensorPoolMock.mockRejectedValue(new Error('classifier down'));

    const result = await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(result.contradicts).toBe(false);
    expect(seen).toEqual([
      { arm: 'convention', workspaceId: 'ws_1', examined: 0, error: null },
      {
        arm: 'fact',
        workspaceId: 'ws_1',
        examined: 0,
        error: 'classifier down',
      },
    ]);
  });

  it('an observer that throws cannot fail the admission decision', async () => {
    const alsoStop = observeSensorSweep(() => {
      throw new Error('observer exploded');
    });
    examineFactSensorPoolMock.mockResolvedValue([]);

    try {
      const result = await resolveContradictsLiveAtom({
        workspaceId: 'ws_1',
        body: 'Retros are not published any more',
        category: null,
        realitySource: REALITY_SOURCE,
      });

      expect(result.contradicts).toBe(false);
      // …and the well-behaved listener registered first still received both.
      expect(seen.map((o) => o.arm)).toEqual(['convention', 'fact']);
    } finally {
      alsoStop();
    }
  });

  it('the disposer actually detaches the listener', async () => {
    stop();
    examineFactSensorPoolMock.mockResolvedValue([]);

    await resolveContradictsLiveAtom({
      workspaceId: 'ws_1',
      body: 'Retros are not published any more',
      category: null,
      realitySource: REALITY_SOURCE,
    });

    expect(seen).toEqual([]);
    stop = (): void => {};
  });
});

// With no AI key, the classifier cannot run, so the
// agent's own answers stand in for its labels. Without answers, the gate takes
// the lexical check rather than a detector that would throw on every call.
describe('resolveContradictsLiveAtom: with no AI key', () => {
  const noKey = (): void => {
    (isProviderAvailable as jest.Mock).mockReturnValue(false);
  };
  afterEach(() => {
    (isProviderAvailable as jest.Mock).mockReturnValue(true);
  });

  const CAPTURE = {
    workspaceId: 'ws_1',
    body: 'Run the API tests with pnpm test:api',
    category: ConventionCategory.OTHER,
    realitySource: {
      label: 'a capture',
      ref: 'sess_1',
      kind: 'capture_examination' as const,
    },
  };

  it('takes the lexical check when the agent gave no answers', async () => {
    noKey();
    findContradictingActiveConventionsMock.mockResolvedValue([]);

    const result = await resolveContradictsLiveAtom(CAPTURE);

    expect(result.contradicts).toBe(false);
    expect(detectContradictsLiveAtomMock).not.toHaveBeenCalled();
    expect(examineSensorPoolMock).not.toHaveBeenCalled();
  });

  it("hands the detector the agent's answers as its judge", async () => {
    noKey();
    detectContradictsLiveAtomMock.mockImplementation(
      async (
        _input: unknown,
        judge: (c: { id: string; body: string }) => Promise<string | null>
      ) => ({
        contradicts:
          (await judge({ id: 'conv_npm', body: 'Use npm' })) === 'CONTRADICTS',
        incumbent: { id: 'conv_npm', entityType: 'CONVENTION' },
        examined: [{ conventionId: 'conv_npm', verdict: 'CONTRADICTS' }],
      })
    );

    const result = await resolveContradictsLiveAtom({
      ...CAPTURE,
      agentAnswers: new Map([['conv_npm', ConflictLabel.CONTRADICTS]]),
    });

    expect(result.contradicts).toBe(true);
    expect(detectContradictsLiveAtomMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: CAPTURE.body }),
      expect.any(Function)
    );
    // An agent judging its own capture is not reality speaking about the
    // rule, so nothing is recorded as corroboration or contradiction.
    expect(recordCaptureExaminationsMock).not.toHaveBeenCalled();
    expect(examineSensorPoolMock).not.toHaveBeenCalled();
  });

  it('holds a near-duplicate the agent called new: answers only make it stricter', async () => {
    noKey();
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
    });
    findContradictingActiveConventionsMock.mockResolvedValue([
      { id: 'conv_pnpm' },
    ]);

    const result = await resolveContradictsLiveAtom({
      ...CAPTURE,
      agentAnswers: new Map([['conv_pnpm', ConflictLabel.UNRELATED]]),
    });

    expect(result).toEqual({ contradicts: true });
  });

  it('lets a near-duplicate the agent called the same rule fold into it', async () => {
    noKey();
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
      nearest: { conventionId: 'conv_pnpm', label: 'DUPLICATE', score: 0.9 },
    });
    findContradictingActiveConventionsMock.mockResolvedValue([
      { id: 'conv_pnpm' },
    ]);

    const result = await resolveContradictsLiveAtom({
      ...CAPTURE,
      agentAnswers: new Map([['conv_pnpm', ConflictLabel.DUPLICATE]]),
    });

    expect(result.contradicts).toBe(false);
    expect(result.nearest).toEqual(
      expect.objectContaining({ conventionId: 'conv_pnpm' })
    );
  });

  it('with a key, ignores answers and lets the model judge', async () => {
    detectContradictsLiveAtomMock.mockResolvedValue({
      contradicts: false,
      examined: [],
    });

    await resolveContradictsLiveAtom({
      ...CAPTURE,
      agentAnswers: new Map([['conv_npm', ConflictLabel.CONTRADICTS]]),
    });

    expect(detectContradictsLiveAtomMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: CAPTURE.body })
    );
    expect(detectContradictsLiveAtomMock.mock.calls[0]).toHaveLength(1);
  });
});
