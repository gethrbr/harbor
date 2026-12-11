/**
 * Triage of proposals against a real Postgres: who may read one, the guard on
 * the quoted text and on the capturing session, approve, dismiss, routing to
 * the owner, the list with its origins, and the approval card preview.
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
  ConventionStatus,
  RecommendationStatus,
} from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import {
  approveProposal,
  dismissProposal,
  getReadableProposal,
  LISTED_BODY_CHARS,
  listProposals,
  OwnCaptureRefusedError,
  proposalEvidence,
  proposalOrigins,
  proposalOriginSessions,
  routeProposalToOwner,
  stageTriageForCard,
} from '@/services/proposal-review.service';

let workspaceId: string;
let otherWorkspaceId: string;
let userId: string;
let spaceId: string;
let foreignSpaceId: string;

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 80));

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `pr-${tag}@example.test`, name: 'Pat Review' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `pr-${tag}`, ownerId: user.id },
  });
  const otherWs = await prisma.workspace.create({
    data: { name: `pr2-${tag}`, ownerId: user.id },
  });
  const space = await prisma.space.create({
    data: { name: 'payments', workspaceId: ws.id },
  });
  const foreign = await prisma.space.create({
    data: { name: 'elsewhere', workspaceId: otherWs.id },
  });
  workspaceId = ws.id;
  otherWorkspaceId = otherWs.id;
  userId = user.id;
  spaceId = space.id;
  foreignSpaceId = foreign.id;
});

afterEach(async () => {
  await settle();
  await prisma.contextOutboxEvent.deleteMany({
    where: { workspaceId: { in: [workspaceId, otherWorkspaceId] } },
  });
  await prisma.contextEvent.deleteMany({
    where: { workspaceId: { in: [workspaceId, otherWorkspaceId] } },
  });
  await prisma.workspace.deleteMany({
    where: { id: { in: [workspaceId, otherWorkspaceId] } },
  });
  await prisma.user.deleteMany({ where: { id: userId } });
});

const actor = (): { workspaceId: string; userId: string } => ({
  workspaceId,
  userId,
});

async function proposal(
  body: string,
  over: {
    scopeLevel?: ContextScopeLevel | null;
    spaceId?: string | null;
    holdReason?: string | null;
  } = {}
): Promise<string> {
  const row = await prisma.recommendation.create({
    data: {
      body,
      workspaceId,
      originatorId: userId,
      scopeLevel:
        over.scopeLevel === undefined
          ? ContextScopeLevel.WORKSPACE
          : over.scopeLevel,
      spaceId: over.spaceId ?? null,
      holdReason: over.holdReason ?? null,
    },
  });
  return row.id;
}

async function capture(
  recommendationId: string,
  sourceSessionId: string,
  evidence?: object
): Promise<string> {
  const chunk = await prisma.stagedMemoryChunk.create({
    data: {
      workspaceId,
      sourceSessionId,
      scope: 'project',
      fileName: 'capture.md',
      content: 'x',
      expiresAt: new Date(Date.now() + 86_400_000),
      userId,
      recommendationId,
      agentSessionId: 'agent-1',
      ...(evidence ? { evidence } : {}),
    },
  });
  return chunk.id;
}

describe('getReadableProposal', () => {
  it('returns workspace-wide and readable-space proposals', async () => {
    const root = await proposal('Use cents for money.');
    const inSpace = await proposal('Refunds need two approvals.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    const nullScope = await proposal('Legacy row with no scope.', {
      scopeLevel: null,
    });
    for (const id of [root, inSpace, nullScope]) {
      expect((await getReadableProposal(actor(), id)).id).toBe(id);
    }
  });

  it('404s a proposal filed in a space the caller cannot read', async () => {
    const hidden = await proposal('Hidden.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: foreignSpaceId,
    });
    await expect(getReadableProposal(actor(), hidden)).rejects.toMatchObject({
      statusCode: 404,
    });
    const noSpace = await proposal('Project scope, no space.', {
      scopeLevel: ContextScopeLevel.PROJECT,
    });
    await expect(getReadableProposal(actor(), noSpace)).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe('approve, dismiss and route', () => {
  it('approves a proposal into a live rule', async () => {
    const id = await proposal('Always run the linter before you push.');
    await approveProposal(actor(), id, {}, null, null);
    const rec = await prisma.recommendation.findUniqueOrThrow({
      where: { id },
    });
    expect(rec.status).toBe(RecommendationStatus.APPROVED);
    const rule = await prisma.convention.findFirst({
      where: { workspaceId, recommendationId: id },
    });
    expect(rule?.status).toBe(ConventionStatus.ACTIVE);
  });

  it('refuses a quote of a different proposal', async () => {
    const id = await proposal('Always run the linter before you push.');
    await expect(
      approveProposal(actor(), id, {}, null, 'Deploy on Fridays.')
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('accepts the quote as listed, cut at the listing limit with an ellipsis', async () => {
    const long = `${'word '.repeat(LISTED_BODY_CHARS / 5)}tail of a long proposal`;
    const id = await proposal(long);
    const cut = `${long.slice(0, LISTED_BODY_CHARS)}…`;
    await dismissProposal(actor(), id, null, cut);
    const rec = await prisma.recommendation.findUniqueOrThrow({
      where: { id },
    });
    expect(rec.status).toBe(RecommendationStatus.DISMISSED);
  });

  it('refuses to triage a proposal from the session that captured it', async () => {
    const id = await proposal('Keep PRs under 400 lines.');
    await capture(id, 'session-a');
    await expect(
      dismissProposal(actor(), id, 'session-a', 'Keep PRs under 400 lines.')
    ).rejects.toBeInstanceOf(OwnCaptureRefusedError);
    // Another session may.
    await dismissProposal(actor(), id, 'session-b', null);
    expect(
      (await prisma.recommendation.findUniqueOrThrow({ where: { id } })).status
    ).toBe(RecommendationStatus.DISMISSED);
  });

  it('does not route to an owner when the incumbent does not exist', async () => {
    const id = await proposal('Ship from main.');
    expect(
      await routeProposalToOwner(actor(), id, 'ka_conv_missing', null, null)
    ).toEqual({ routed: false, conflictId: null, resolution: null });
  });
});

describe('the origins of proposals', () => {
  it('maps each proposal to the session and evidence of its capture', async () => {
    const byRec = await proposal('Linked by recommendation id.');
    const bySource = await proposal('Linked by source id.');
    await capture(byRec, 'session-1', { files: ['src/a.ts'], snippets: [''] });
    const chunk = await prisma.stagedMemoryChunk.create({
      data: {
        workspaceId,
        sourceSessionId: 'session-2',
        scope: 'project',
        fileName: 'capture.md',
        content: 'x',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await prisma.recommendation.update({
      where: { id: bySource },
      data: { sourceId: chunk.id },
    });
    const rows = [
      { id: byRec, sourceId: null },
      { id: bySource, sourceId: chunk.id },
    ];
    const sessions = await proposalOriginSessions(workspaceId, rows);
    expect(sessions.get(byRec)).toBe('session-1');
    expect(sessions.get(bySource)).toBe('session-2');
    const evidence = await proposalEvidence(workspaceId, rows);
    expect(evidence.get(byRec)).toEqual({ files: ['src/a.ts'] });
    expect(evidence.has(bySource)).toBe(false);
    const origins = await proposalOrigins(workspaceId, rows);
    expect(origins.get(byRec)?.agentSessionId).toBe('agent-1');
    expect(await proposalOrigins(workspaceId, [])).toEqual(new Map());
  });

  it('lists proposals with evidence, the imported file and why one is held', async () => {
    const imported = await proposal('Imported from CLAUDE.md.');
    await capture(imported, 'rules-import:binding1:CLAUDE.md#0');
    const withEvidence = await proposal('Has evidence.');
    await capture(withEvidence, 'session-x', { statedBy: 'use cents' });
    await proposal('Plain.');
    const listed = await listProposals(actor());
    const byId = new Map(listed.map((row) => [row.id, row]));
    expect(byId.get(imported)).toMatchObject({ importedFrom: 'CLAUDE.md' });
    expect(byId.get(imported)?.heldBecause).toEqual(expect.any(String));
    expect(byId.get(withEvidence)).toMatchObject({
      evidence: { statedBy: 'use cents' },
      importedFrom: null,
      heldBecause: null,
    });
    expect(listed).toHaveLength(3);
  });
});

describe('stageTriageForCard', () => {
  it('names the problem when the proposal cannot be found', async () => {
    const staged = await stageTriageForCard(actor(), { id: 'missing' });
    expect(staged.preview.problem).toMatch(/could not find this proposal/);
  });

  it('pins the stored text when the quote matches, and names the space', async () => {
    const id = await proposal('Refunds need two approvals.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    const staged = await stageTriageForCard(actor(), {
      id,
      proposalText: '  Refunds   need two approvals. ',
    });
    expect(staged.preview).toEqual({
      text: 'Refunds need two approvals.',
      space: 'payments',
    });
    expect(staged.args.proposalText).toBe('Refunds need two approvals.');
  });

  it('says the whole workspace and flags a quote of a different proposal', async () => {
    const id = await proposal('Use cents for money.');
    const staged = await stageTriageForCard(actor(), {
      id,
      proposalText: 'Something else entirely.',
    });
    expect(staged.preview.space).toBe('the whole workspace');
    expect(staged.preview.problem).toMatch(/different proposal/);
  });

  it('accepts a long proposal quoted as the masked listing showed it', async () => {
    const long = `${'step '.repeat(LISTED_BODY_CHARS / 5)}and the end`;
    const id = await proposal(long);
    const staged = await stageTriageForCard(actor(), {
      id,
      proposalText: long.slice(0, LISTED_BODY_CHARS),
    });
    expect(staged.preview.problem).toBeUndefined();
    const wrong = await stageTriageForCard(actor(), {
      id,
      proposalText: 'not it',
    });
    expect(wrong.preview.problem).toMatch(/different proposal/);
  });
});
