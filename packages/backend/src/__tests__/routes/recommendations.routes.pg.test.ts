/**
 * The review queue, `/v1/workspaces/:id/context/recommendations`, end to end
 * on the test database: listing and counting what waits, approving one into a
 * rule (with the reviewer's edit), dismissing, the bulk forms with a row that
 * fails, the contradiction check, and the 404 for a proposal that is not there.
 */
import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('recs');
  base = `/v1/workspaces/${app.workspaceId}/context/recommendations`;
});

afterAll(async () => {
  await app.close();
});

async function proposal(
  body: string,
  type: 'CONVENTION' | 'FACT' = 'CONVENTION'
): Promise<string> {
  const row = await prisma.recommendation.create({
    data: {
      workspaceId: app.workspaceId,
      spaceId: app.spaceId,
      scopeLevel: 'PROJECT',
      body,
      type,
      category: 'WORKFLOW',
      status: 'PENDING',
      originatorId: app.userId,
    },
  });
  return row.id;
}

describe('the review queue', () => {
  it('lists and counts what waits for review, and reads one', async () => {
    const id = await proposal(
      'Run the linter before every commit so CI stays green.'
    );

    const list = await app.get(`${base}?status=PENDING`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body.data)).toContain(id);

    const count = await app.get(`${base}/count`);
    expect(count.status).toBe(200);
    expect(JSON.stringify(count.body.data)).toMatch(/[1-9]/);

    const one = await app.get(`${base}/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.data.id).toBe(id);
  });

  it('answers 404 for a proposal that does not exist', async () => {
    const res = await app.get(`${base}/${randomUUID()}`);

    expect(res.status).toBe(404);
  });

  it("approves a proposal into a live rule, with the reviewer's edit", async () => {
    const id = await proposal('Use pnpm, not npm, in this repo.');

    const res = await app.post(`${base}/${id}/approve`, {
      body: 'Use pnpm, never npm, for every install in this repo.',
    });

    expect(res.status).toBe(200);
    const row = await prisma.recommendation.findUniqueOrThrow({
      where: { id },
    });
    expect(row.status).toBe('APPROVED');
    const rule = await prisma.convention.findFirst({
      where: { workspaceId: app.workspaceId, body: { contains: 'never npm' } },
    });
    expect(rule).not.toBeNull();
  });

  it('dismisses a proposal and will not approve it afterwards', async () => {
    const id = await proposal('Write every test in plain English sentences.');

    const res = await app.post(`${base}/${id}/dismiss`, {});
    expect(res.status).toBe(200);
    const row = await prisma.recommendation.findUniqueOrThrow({
      where: { id },
    });
    expect(row.status).toBe('DISMISSED');

    const again = await app.post(`${base}/${id}/approve`, {});
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  it('bulk-approves, reporting the row that failed beside the ones that passed', async () => {
    const first = await proposal('Keep every migration in its own commit.');
    const second = await proposal('Name branches after the ticket they close.');
    const missing = randomUUID();

    const res = await app.post(`${base}/bulk-approve`, {
      items: [
        { recommendationId: first },
        { recommendationId: second },
        { recommendationId: missing },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.data.approved).toBe(2);
    expect(res.body.data.failed).toBe(1);
    const failed = (
      res.body.data.results as Array<{
        recommendationId: string;
        ok: boolean;
        status?: number;
      }>
    ).find((r) => !r.ok);
    expect(failed).toMatchObject({ recommendationId: missing, status: 404 });
  });

  it('bulk-dismisses, the same way', async () => {
    const first = await proposal('Always squash before merging.');

    const res = await app.post(`${base}/bulk-dismiss`, {
      recommendationIds: [first, randomUUID()],
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ dismissed: 1, failed: 1 });
    const row = await prisma.recommendation.findUniqueOrThrow({
      where: { id: first },
    });
    expect(row.status).toBe('DISMISSED');
  });

  it('checks a rule proposal for contradictions, and says a fact is not checked', async () => {
    const rule = await proposal('Deploy only on weekdays before noon.');
    const fact = await proposal(
      'The staging database lives in eu-west-1.',
      'FACT'
    );

    const checked = await app.get(`${base}/${rule}/contradictions`);
    expect(checked.status).toBe(200);
    expect(Array.isArray(checked.body.data.candidates)).toBe(true);

    const skipped = await app.get(`${base}/${fact}/contradictions`);
    expect(skipped.status).toBe(200);
    expect(skipped.body.data).toEqual({
      candidates: [],
      usedLlm: false,
      supported: false,
    });
  });

  it('routes nothing when the rule it names does not exist', async () => {
    const id = await proposal('Pin every dependency to an exact version.');

    const res = await app.post(`${base}/${id}/route-to-owner`, {
      incumbentId: randomUUID(),
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      routed: false,
      conflictId: null,
      resolution: null,
    });
    const row = await prisma.recommendation.findUniqueOrThrow({
      where: { id },
    });
    expect(row.status).toBe('PENDING');
  });
});
