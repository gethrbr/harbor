/**
 * What `replaces` names, resolved against a real Postgres: a rule's own id, a
 * served atom id, a capture's short id, a phrase, and every answer that is not
 * a single match.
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

import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  FactType,
} from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import {
  containsPhrase,
  isSpecificPhrase,
  resolveReplacesTarget,
} from '@/services/replaces-target';

let workspaceId: string;
let userId: string;
let otherUserId: string;

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `rt-${tag}@example.test`, name: 'Rae Target' },
  });
  const other = await prisma.user.create({
    data: { email: `rt2-${tag}@example.test`, name: 'Other' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `rt-${tag}`, ownerId: user.id },
  });
  workspaceId = ws.id;
  userId = user.id;
  otherUserId = other.id;
});

afterEach(async () => {
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({
    where: { id: { in: [userId, otherUserId] } },
  });
});

async function rule(
  body: string,
  over: { status?: ConventionStatus; recommendationId?: string } = {}
): Promise<string> {
  const row = await prisma.convention.create({
    data: {
      body,
      category: ConventionCategory.WORKFLOW,
      status: over.status ?? ConventionStatus.ACTIVE,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      workspaceId,
      createdById: userId,
      recommendationId: over.recommendationId ?? null,
    },
  });
  return row.id;
}

const resolve = (
  replaces: string,
  asUser: string = userId
): ReturnType<typeof resolveReplacesTarget> =>
  resolveReplacesTarget({ workspaceId, userId: asUser, replaces });

describe('the phrase helpers', () => {
  it('asks for two words and twelve characters', () => {
    expect(isSpecificPhrase('integer cents only')).toBe(true);
    expect(isSpecificPhrase('api')).toBe(false);
    expect(isSpecificPhrase('a b')).toBe(false);
    expect(isSpecificPhrase('supercalifragilistic')).toBe(false);
  });

  it('escapes LIKE wildcards and the backslash', () => {
    expect(containsPhrase('50% of a_b\\c')).toEqual({
      contains: '50\\% of a\\_b\\\\c',
      mode: 'insensitive',
    });
  });
});

describe('resolveReplacesTarget', () => {
  it('answers none for an empty name', async () => {
    expect(await resolve('   ')).toEqual({ status: 'none' });
  });

  it('finds a live rule by its id, with or without a leading #, and by its served id', async () => {
    const id = await rule('Store money as integer cents only.');
    for (const named of [id, `#${id}`, `ka_conv_${id}`]) {
      const found = await resolve(named);
      expect(found.status).toBe('found');
      if (found.status === 'found') expect(found.rule.id).toBe(id);
    }
  });

  it('finds a live memory by its served id', async () => {
    const fact = await prisma.fact.create({
      data: {
        name: 'Billing',
        description: 'How billing stores money',
        content: 'Amounts are stored in cents.',
        type: FactType.REFERENCE,
        category: ConventionCategory.ARCHITECTURE,
        status: ConventionStatus.ACTIVE,
        workspaceId,
        createdById: userId,
      },
    });
    const found = await resolve(`ka_tmem_${fact.id}`);
    expect(found.status).toBe('found');
  });

  it('finds the rule a capture of yours was promoted into by its short id', async () => {
    const recommendation = await prisma.recommendation.create({
      data: { body: 'Use cents.', workspaceId },
    });
    const id = await rule('Use integer cents for every amount.', {
      recommendationId: recommendation.id,
    });
    await prisma.stagedMemoryChunk.create({
      data: {
        workspaceId,
        sourceSessionId: 'sess-1',
        scope: 'project',
        fileName: 'capture.md',
        content: 'Use cents.',
        expiresAt: new Date(Date.now() + 86_400_000),
        userId,
        shortId: 'lrn_a3f1',
        recommendationId: recommendation.id,
      },
    });
    const found = await resolve('#lrn_a3f1');
    expect(found.status).toBe('found');
    if (found.status === 'found') expect(found.rule.id).toBe(id);
    // The same short id from someone else names none of their captures.
    expect(await resolve('lrn_a3f1', otherUserId)).toEqual({
      status: 'not_your_capture',
    });
  });

  it('says none for your own capture that is not live yet', async () => {
    await prisma.stagedMemoryChunk.create({
      data: {
        workspaceId,
        sourceSessionId: 'sess-2',
        scope: 'project',
        fileName: 'capture.md',
        content: 'Pending.',
        expiresAt: new Date(Date.now() + 86_400_000),
        userId,
        shortId: 'lrn_b4',
      },
    });
    expect(await resolve('lrn_b4')).toEqual({ status: 'none' });
  });

  it('refuses a single word that is not an id', async () => {
    await rule('The api uses REST.');
    expect(await resolve('api')).toEqual({ status: 'phrase_too_short' });
  });

  it('matches a phrase case-insensitively against live rules only', async () => {
    const id = await rule('Store money as Integer Cents only.');
    await rule('Old: integer cents only, archived.', {
      status: ConventionStatus.ARCHIVED,
    });
    const found = await resolve('integer cents only');
    expect(found.status).toBe('found');
    if (found.status === 'found') expect(found.rule.id).toBe(id);
  });

  it('says how many when a phrase matches several, and none when nothing', async () => {
    await rule('Deploy from the release branch on Monday.');
    await rule('Never deploy from the release branch on Friday.');
    expect(await resolve('from the release branch')).toEqual({
      status: 'several',
      count: 2,
    });
    expect(await resolve('nothing says this phrase')).toEqual({
      status: 'none',
    });
  });

  it('answers failed instead of throwing when the lookup breaks', async () => {
    const spy = jest
      .spyOn(prisma.space, 'findMany')
      .mockRejectedValueOnce(new Error('db down'));
    try {
      expect(await resolve('integer cents only')).toEqual({ status: 'failed' });
    } finally {
      spy.mockRestore();
    }
  });
});
