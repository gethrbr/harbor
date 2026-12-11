/**
 * The contradiction detector against a real Postgres pool: the approve
 * dialog's lexical, negation and model passes, the capture gate with a model or
 * an agent's answers, the supersession check, both sensor sweeps, and the fact
 * check.
 *
 * The model calls (embeddings, the pair classifier, the rerank completion) are
 * replaced; the rule pool, the scope cascade and every scoring step are real.
 */

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockClassify = jest.fn();
jest.mock('@/lib/kg/conflict-classifier', () => ({
  ...jest.requireActual('@/lib/kg/conflict-classifier'),
  classifyConflictPair: (...args: unknown[]) => mockClassify(...args),
}));

import {
  cosineSimilarity,
  embedTexts,
  generateCompletion,
  isProviderAvailable,
} from '@harbor/ai';
import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  FactType,
  LearningKind,
} from '@prisma/client';

import { CAPTURE_SIGNAL_KIND } from '@/lib/kg/reality-signal';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import {
  agentAnswerJudge,
  conflictModelAvailable,
  ContradictionService,
  type FindContradictionsInput,
} from '@/services/contradiction.service';

const embed = embedTexts as jest.Mock;
const cosine = cosineSimilarity as jest.Mock;
const complete = generateCompletion as jest.Mock;
const providerAvailable = isProviderAvailable as jest.Mock;
const warn = logger.warn as jest.Mock;

const service = new ContradictionService();

let workspaceId: string;
let userId: string;
let spaceId: string;
let otherSpaceId: string;

/** Texts about package managers sit together; everything else is far away. */
function vectorFor(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes('pnpm') || lower.includes('yarn')) return [1, 0, 0];
  if (lower.includes('staging')) return [0, 1, 0];
  return [0, 0, 1];
}

function realCosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += a[i] * b[i];
    na += a[i] ** 2;
    nb += b[i] ** 2;
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

beforeEach(async () => {
  mockClassify.mockReset();
  warn.mockClear();
  embed.mockReset();
  embed.mockImplementation(async (texts: string[]) => texts.map(vectorFor));
  cosine.mockReset();
  cosine.mockImplementation(realCosine);
  complete.mockReset();
  providerAvailable.mockReset();
  providerAvailable.mockReturnValue(true);

  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `cd-${tag}@example.test`, name: 'Con Tra' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `cd-${tag}`, ownerId: user.id },
  });
  const space = await prisma.space.create({
    data: { name: 'web', workspaceId: ws.id },
  });
  const other = await prisma.space.create({
    data: { name: 'api', workspaceId: ws.id },
  });
  workspaceId = ws.id;
  userId = user.id;
  spaceId = space.id;
  otherSpaceId = other.id;
});

afterEach(async () => {
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function rule(
  body: string,
  over: {
    scopeLevel?: ContextScopeLevel;
    spaceId?: string | null;
    status?: ConventionStatus;
    category?: ConventionCategory;
    kind?: LearningKind;
  } = {}
): Promise<string> {
  const row = await prisma.convention.create({
    data: {
      body,
      category: over.category ?? ConventionCategory.TOOLING,
      kind: over.kind ?? LearningKind.CONVENTION,
      status: over.status ?? ConventionStatus.ACTIVE,
      scopeLevel: over.scopeLevel ?? ContextScopeLevel.WORKSPACE,
      spaceId: over.spaceId ?? null,
      spaceIds: over.spaceId ? [over.spaceId] : [],
      workspaceId,
      createdById: userId,
    },
  });
  return row.id;
}

async function fact(content: string): Promise<string> {
  const row = await prisma.fact.create({
    data: {
      name: 'Fact',
      description: 'A fact',
      content,
      type: FactType.REFERENCE,
      category: ConventionCategory.TOOLING,
      status: ConventionStatus.ACTIVE,
      workspaceId,
      createdById: userId,
    },
  });
  return row.id;
}

function input(
  body: string,
  over: Partial<FindContradictionsInput> = {}
): FindContradictionsInput {
  return {
    workspaceId,
    body,
    target: { scopeLevel: ContextScopeLevel.WORKSPACE, spaceId: null },
    ...over,
  };
}

function verdict(
  label: string,
  confidence = 0.9
): {
  label: string;
  confidence: number;
} {
  return { label, confidence };
}

describe('the model gate helpers', () => {
  it('says whether the classifier model has a key', () => {
    expect(conflictModelAvailable()).toBe(true);
    providerAvailable.mockReturnValue(false);
    expect(conflictModelAvailable()).toBe(false);
  });

  it('answers with the agent label for a shown rule and null otherwise', async () => {
    const judge = agentAnswerJudge(new Map([['a', 'CONTRADICTS']]));
    expect(await judge({ id: 'a', body: 'x' })).toBe('CONTRADICTS');
    expect(await judge({ id: 'b', body: 'x' })).toBeNull();
  });
});

describe('findContradictions', () => {
  it('returns nothing for an empty body or an empty pool', async () => {
    expect(await service.findContradictions(input('   '))).toEqual({
      candidates: [],
      usedLlm: false,
    });
    expect(
      await service.findContradictions(input('Always use pnpm for installs.'))
    ).toEqual({ candidates: [], usedLlm: false });
  });

  it('flags a negation of a live rule, and the model can raise its score', async () => {
    const id = await rule('Always use pnpm to install packages.');
    complete.mockResolvedValue({ text: '1=contradicts,0.99' });
    const result = await service.findContradictions(
      input('Never use pnpm to install packages.', { requestedBy: userId })
    );
    expect(result.usedLlm).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      id,
      kind: 'SEMANTIC',
      severity: 'BLOCK',
      score: 0.99,
    });
    expect(complete.mock.calls[0][0].meter.userId).toBe(userId);
  });

  it('keeps the lexical verdict when the model agrees or answers nonsense', async () => {
    await rule('Always use pnpm to install packages.');
    complete.mockResolvedValue({ text: '1=agrees,0.99\nnonsense' });
    const agrees = await service.findContradictions(
      input('Never use pnpm to install packages.')
    );
    expect(agrees.candidates[0].kind).toBe('NEGATION');
    expect(agrees.candidates[0].reason).toMatch(/negates/);

    complete.mockResolvedValue({ text: '1=maybe,0.99' });
    const odd = await service.findContradictions(
      input('Never use pnpm to install packages.')
    );
    expect(odd.candidates[0].kind).toBe('NEGATION');
  });

  it('falls back to lexical scoring when the model call fails', async () => {
    await rule('Always use pnpm to install packages.');
    complete.mockRejectedValue(new Error('timeout'));
    const result = await service.findContradictions(
      input('Always use pnpm to install packages!')
    );
    expect(result.usedLlm).toBe(false);
    expect(result.candidates[0]).toMatchObject({
      kind: 'NEAR_DUPLICATE',
      severity: 'BLOCK',
      reason: 'Near-duplicate phrasing: same rule restated',
    });
    expect(warn).toHaveBeenCalledWith(
      '[contradiction] LLM rerank failed, falling back',
      expect.anything()
    );
  });

  it('warns once that the model pass is off when there is no key', async () => {
    await rule('Always use pnpm to install packages.');
    providerAvailable.mockReturnValue(false);
    const first = await service.findContradictions(
      input('Always use pnpm to install every package.')
    );
    await service.findContradictions(
      input('Always use pnpm to install every package.')
    );
    expect(first.usedLlm).toBe(false);
    expect(complete).not.toHaveBeenCalled();
    const keyWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes('API key')
    );
    expect(keyWarnings.length).toBeLessThanOrEqual(1);
  });

  it('follows the scope cascade, the category and the exclusions', async () => {
    const inOtherSpace = await rule('Always use pnpm to install packages.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: otherSpaceId,
    });
    const inSpace = await rule('Always use pnpm to install the packages.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    const styled = await rule('Always use pnpm to install packages now.', {
      category: ConventionCategory.STYLE,
    });
    complete.mockResolvedValue({ text: '' });
    const scoped = await service.findContradictions(
      input('Always use pnpm to install packages.', {
        target: { scopeLevel: ContextScopeLevel.PROJECT, spaceId },
        category: ConventionCategory.TOOLING,
      })
    );
    const ids = scoped.candidates.map((candidate) => candidate.id);
    expect(ids).toContain(inSpace);
    expect(ids).not.toContain(inOtherSpace);
    expect(ids).not.toContain(styled);

    const excluded = await service.findContradictions(
      input('Always use pnpm to install packages.', {
        excludeIds: [inOtherSpace, inSpace, styled],
      })
    );
    expect(excluded.candidates).toEqual([]);
  });

  it('folds a classifier-confirmed contradiction into the dialog', async () => {
    const id = await rule('Use yarn for every install in this repo.');
    mockClassify.mockResolvedValue(verdict('CONTRADICTS'));
    const result = await service.findContradictions(
      input('Package installs go through pnpm only.', {
        classifySemantic: true,
      })
    );
    expect(result.usedLlm).toBe(true);
    expect(result.candidates).toEqual([
      expect.objectContaining({ id, kind: 'SEMANTIC', severity: 'WARN' }),
    ]);
  });

  it('lets the semantic verdict win a row both passes found', async () => {
    const id = await rule('Always use pnpm to install packages.');
    mockClassify.mockResolvedValue(verdict('CONTRADICTS', 0.7));
    complete.mockResolvedValue({ text: '' });
    const result = await service.findContradictions(
      input('Never use pnpm to install packages.', { classifySemantic: true })
    );
    expect(result.candidates.filter((c) => c.id === id)).toHaveLength(1);
    expect(result.candidates[0].kind).toBe('SEMANTIC');
  });

  it('shows nothing extra when the semantic preview fails', async () => {
    await rule('Use yarn for every install in this repo.');
    mockClassify.mockResolvedValue(verdict('CONTRADICTS'));
    const spy = jest
      .spyOn(prisma.workspace, 'findUnique')
      .mockRejectedValue(new Error('db down'));
    const spyFact = jest
      .spyOn(prisma.integrationUserMapping, 'findMany')
      .mockRejectedValue(new Error('db down'));
    try {
      const result = await service.findContradictions(
        input('Package installs go through pnpm only.', {
          classifySemantic: true,
        })
      );
      expect(result.candidates).toEqual([]);
    } finally {
      spy.mockRestore();
      spyFact.mockRestore();
    }
  });
});

describe('detectContradictsLiveAtom', () => {
  it('returns no contradiction for an empty body or no neighbours', async () => {
    expect(await service.detectContradictsLiveAtom(input(''))).toEqual({
      contradicts: false,
    });
    expect(
      await service.detectContradictsLiveAtom(input('Deploy from staging.'))
    ).toEqual({ contradicts: false });
  });

  it('stops at the first contradiction and reports what it examined', async () => {
    const id = await rule('Use yarn for every install in this repo.');
    mockClassify.mockResolvedValue(verdict('CONTRADICTS'));
    const result = await service.detectContradictsLiveAtom(
      input('Package installs go through pnpm only.')
    );
    expect(result).toMatchObject({
      contradicts: true,
      incumbent: { id },
      label: 'CONTRADICTS',
      examined: [{ conventionId: id, contradicted: true }],
    });
  });

  it('keeps the nearest duplicate ahead of a refinement', async () => {
    const refines = await rule('Use pnpm, and pin its version.');
    const duplicate = await rule('Install with pnpm.');
    const judge = agentAnswerJudge(
      new Map([
        [refines, 'REFINES'],
        [duplicate, 'DUPLICATE'],
      ])
    );
    const result = await service.detectContradictsLiveAtom(
      input('Installs use pnpm.'),
      judge
    );
    expect(result.contradicts).toBe(false);
    expect(result.examined).toHaveLength(2);
    expect(result.nearest).toMatchObject({
      label: 'DUPLICATE',
      conventionId: duplicate,
    });
  });

  it('notes a refinement when nothing duplicates, and skips unjudged rules', async () => {
    const refines = await rule('Use pnpm, and pin its version.');
    await rule('Yarn is fine for scripts.');
    const result = await service.detectContradictsLiveAtom(
      input('Installs use pnpm.'),
      agentAnswerJudge(new Map([[refines, 'REFINES']]))
    );
    expect(result.examined).toEqual([
      { conventionId: refines, contradicted: false },
    ]);
    expect(result.nearest).toMatchObject({ label: 'REFINES' });
  });
});

describe('detectSupersededIncumbents', () => {
  it('reports nothing without a model or for an empty body', async () => {
    await rule('Use yarn for every install in this repo.');
    expect(await service.detectSupersededIncumbents(input('   '))).toEqual({
      incumbents: [],
      examined: [],
    });
    providerAvailable.mockReturnValue(false);
    expect(
      await service.detectSupersededIncumbents(input('Installs use pnpm.'))
    ).toEqual({ incumbents: [], examined: [] });
  });

  it('reports nothing when the semantic narrow is down', async () => {
    await rule('Use yarn for every install in this repo.');
    embed.mockRejectedValue(new Error('embeddings down'));
    expect(
      await service.detectSupersededIncumbents(input('Installs use pnpm.'))
    ).toEqual({ incumbents: [], examined: [] });
    expect(warn).toHaveBeenCalledWith(
      '[contradiction] supersession skipped: the semantic narrow was unavailable',
      { workspaceId }
    );
  });

  it('reports nothing when no rule is near', async () => {
    await rule('Deploy from staging first.');
    expect(
      await service.detectSupersededIncumbents(input('Installs use pnpm.'))
    ).toEqual({ incumbents: [], examined: [] });
  });

  it('examines every candidate, skips a failed classify and keeps the wanted labels', async () => {
    const contradicts = await rule('Use yarn for every install.');
    const duplicate = await rule('Install packages with pnpm.');
    const broken = await rule('Yarn workspaces hold the monorepo.');
    mockClassify.mockImplementation(async (incumbent: string) => {
      if (incumbent.includes('workspaces')) throw new Error('timeout');
      if (incumbent.includes('with pnpm')) return verdict('DUPLICATE', 0.8);
      return { label: 'CONTRADICTS' };
    });
    const result = await service.detectSupersededIncumbents({
      ...input('Installs use pnpm.'),
      labels: ['CONTRADICTS', 'DUPLICATE'],
    });
    expect(result.examined.map((row) => row.conventionId).sort()).toEqual(
      [contradicts, duplicate].sort()
    );
    expect(
      result.incumbents.map((row) => [row.id, row.label, row.confidence])
    ).toEqual(
      expect.arrayContaining([
        [contradicts, 'CONTRADICTS', null],
        [duplicate, 'DUPLICATE', 0.8],
      ])
    );
    expect(result.examined.some((row) => row.conventionId === broken)).toBe(
      false
    );
  });
});

describe('the sensor sweeps', () => {
  it('examines the rules the admission pass did not, and records no failed classify', async () => {
    const seen = await rule('Use yarn for every install.');
    const fresh = await rule('Install packages with pnpm.');
    const broken = await rule('Yarn workspaces hold the monorepo.');
    mockClassify.mockImplementation(async (incumbent: string) => {
      if (incumbent.includes('workspaces')) throw new Error('timeout');
      return verdict('CONTRADICTS');
    });
    const examined = await service.examineSensorPool(
      input('Installs use pnpm.'),
      { alreadyExamined: new Set([seen]), topK: 5, poolTake: 50 }
    );
    expect(examined).toEqual([{ conventionId: fresh, contradicted: true }]);
    expect(examined.some((row) => row.conventionId === broken)).toBe(false);
  });

  it('records nothing for an empty body, an empty pool, a degraded narrow or nothing new', async () => {
    expect(await service.examineSensorPool(input(''))).toEqual([]);
    expect(
      await service.examineSensorPool(input('Installs use pnpm.'))
    ).toEqual([]);
    const only = await rule('Use yarn for every install.');
    expect(
      await service.examineSensorPool(input('Installs use pnpm.'), {
        alreadyExamined: new Set([only]),
      })
    ).toEqual([]);
    embed.mockRejectedValue(new Error('down'));
    expect(
      await service.examineSensorPool(input('Installs use pnpm.'))
    ).toEqual([]);
  });

  it('examines facts the same way', async () => {
    const yarn = await fact('The repo uses yarn workspaces for installs.');
    const broken = await fact('Yarn caches live in the home folder.');
    await fact('Staging deploys at noon.');
    mockClassify.mockImplementation(async (incumbent: string) => {
      if (incumbent.includes('caches')) throw new Error('timeout');
      return verdict('UNRELATED');
    });
    const examined = await service.examineFactSensorPool(
      input('Installs use pnpm.'),
      { topK: 5, poolTake: 50, signalKind: CAPTURE_SIGNAL_KIND }
    );
    expect(examined).toEqual([{ factId: yarn, contradicted: false }]);
    expect(examined.some((row) => row.factId === broken)).toBe(false);

    expect(await service.examineFactSensorPool(input(''))).toEqual([]);
    expect(
      await service.examineFactSensorPool(input('Installs use pnpm.'), {
        alreadyExamined: new Set([yarn, broken]),
      })
    ).toEqual([]);
    embed.mockRejectedValue(new Error('down'));
    expect(
      await service.examineFactSensorPool(input('Installs use pnpm.'))
    ).toEqual([]);
  });

  it('finds no facts in an empty pool', async () => {
    expect(
      await service.examineFactSensorPool(input('Installs use pnpm.'))
    ).toEqual([]);
  });
});

describe('the fact check and the neighbours list', () => {
  it('holds a capture that contradicts the nearest fact', async () => {
    const id = await fact('The repo uses yarn for installs.');
    mockClassify.mockResolvedValue(verdict('CONTRADICTS'));
    const result = await service.detectContradictedFact(
      input('Installs use pnpm.')
    );
    expect(result.examined).toEqual([{ factId: id, contradicted: true }]);
    expect(result.incumbent?.id).toBe(id);
  });

  it('records a clean read, and nothing when the agent was not asked', async () => {
    const id = await fact('The repo uses yarn for installs.');
    const clean = await service.detectContradictedFact(
      input('Installs use pnpm.'),
      agentAnswerJudge(new Map([[id, 'REFINES']]))
    );
    expect(clean).toEqual({ examined: [{ factId: id, contradicted: false }] });
    const silent = await service.detectContradictedFact(
      input('Installs use pnpm.'),
      agentAnswerJudge(new Map())
    );
    expect(silent).toEqual({ examined: [] });
    expect(await service.detectContradictedFact(input(' '))).toEqual({
      examined: [],
    });
  });

  it('has nothing to check with no facts', async () => {
    expect(
      await service.detectContradictedFact(input('Installs use pnpm.'))
    ).toEqual({ examined: [] });
  });

  it('lists the rules and the fact a capture would be checked against', async () => {
    const ruleId = await rule('Use yarn for every install.');
    const factId = await fact('The repo uses yarn for installs.');
    const neighbours = await service.neighboursToCheck(
      input('Installs use pnpm.')
    );
    expect(neighbours.map((row) => row.id)).toEqual([ruleId, factId]);
    expect(await service.neighboursToCheck(input(''))).toEqual([]);
  });
});
