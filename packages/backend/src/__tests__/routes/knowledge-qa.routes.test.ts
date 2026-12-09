/**
 * QA: the `/v1/knowledge` routes under hostile and odd input. Bodies that
 * break the contract, ids built to escape, big snapshots, numbers that must
 * add up across routes, and another workspace's History.
 */
import type { Server } from 'node:http';

import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import request from 'supertest';

import type {
  AgentId,
  CostResponse,
  Finding,
  KnowledgeItem,
  KnowledgeSnapshot,
  KnowledgeSummary,
} from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import { errorHandler } from '@/middleware/error-handler';
import { createKnowledgeRouter } from '@/routes/knowledge.routes';

import {
  type FakeHarbor,
  fakeHarbor,
  fixtureSnapshot,
  scratchHome,
} from '../knowledge/helpers';

function buildApp(harbor: FakeHarbor, user: () => string): Express {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { user: { id: user(), email: 'dev@example.com' } });
    next();
  });
  app.use('/knowledge', createKnowledgeRouter(new KnowledgeService(harbor)));
  app.use(errorHandler);
  return app;
}

function onLoopback(app: Express): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1');
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

const closed = (server: Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()));

describe('/v1/knowledge under hostile input (QA)', () => {
  let home: ReturnType<typeof scratchHome>;
  let harbor: FakeHarbor;
  let app: Server;
  let userId = 'user-1';

  beforeEach(async () => {
    process.env.HARBOR_KNOWLEDGE_ALL_KINDS = '1';
    home = scratchHome();
    userId = 'user-1';
    harbor = fakeHarbor({
      async workspaceFor(id: string) {
        return id === 'user-2' ? 'ws-other' : 'ws-test';
      },
    });
    app = await onLoopback(buildApp(harbor, () => userId));
  });

  afterEach(async () => {
    delete process.env.HARBOR_KNOWLEDGE_ALL_KINDS;
    await closed(app);
    home.restore();
  });

  const scanned = async (): Promise<Finding[]> => {
    expect(
      (
        await request(app)
          .post('/knowledge/snapshot')
          .send(fixtureSnapshot('multi'))
      ).status
    ).toBe(200);
    return (await request(app).get('/knowledge/findings?status=open'))
      .body as Finding[];
  };

  describe('malformed bodies', () => {
    it.each([
      ['optionId a number', { optionId: 7 }],
      ['optionId missing', {}],
      ['itemIds not an array', { optionId: 'keep', itemIds: 'abc' }],
      ['itemIds holding objects', { optionId: 'keep', itemIds: [{}] }],
    ])('a decision with %s is 400, never 500', async (_label, body) => {
      const [finding] = await scanned();
      const res = await request(app)
        .post(`/knowledge/findings/${finding!.id}/decision`)
        .send(body);
      expect(res.status).toBe(400);
    });

    it('a decision with 100,000 itemIds is refused quickly, not worked through', async () => {
      const [finding] = await scanned();
      const started = Date.now();
      const res = await request(app)
        .post(`/knowledge/findings/${finding!.id}/decision`)
        .send({
          optionId: finding!.options[0]!.id,
          itemIds: Array.from({ length: 100_000 }, (_, n) => `id-${n}`),
        });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('an applied report with ok as a string is 400', async () => {
      const [finding] = await scanned();
      const res = await request(app)
        .post(`/knowledge/findings/${finding!.id}/applied`)
        .send({ ok: 'true' });
      expect(res.status).toBe(400);
    });

    it('an item edit with 4,001 characters is 400', async () => {
      await scanned();
      const items = (await request(app).get('/knowledge/items'))
        .body as KnowledgeItem[];
      const res = await request(app)
        .patch(`/knowledge/items/${items[0]!.id}`)
        .send({ text: 'x'.repeat(4001) });
      expect(res.status).toBe(400);
    });
  });

  describe('ids built to escape', () => {
    it.each([
      ['a traversal', '..%2F..%2Fetc%2Fpasswd'],
      ['a NUL', '%00'],
      ['constructor', 'constructor'],
      ['__proto__', '__proto__'],
      ['5,000 characters', 'a'.repeat(5000)],
    ])('finding id %s answers 4xx, never 500', async (_label, id) => {
      await scanned();
      const res = await request(app)
        .post(`/knowledge/findings/${id}/decision`)
        .send({ optionId: 'x' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });

    it.each(['__proto__', 'constructor', 'toString'])(
      'an applied report for finding id %s does not touch the pending map prototype',
      async (id) => {
        await scanned();
        const res = await request(app)
          .post(`/knowledge/findings/${id}/applied`)
          .send({ ok: true });
        expect(res.status).toBe(404);
      }
    );

    it.each(['__proto__', 'constructor', 'hasOwnProperty'])(
      'an edit report for editId %s is 404',
      async (id) => {
        await scanned();
        const res = await request(app)
          .post(`/knowledge/items/edits/${id}/applied`)
          .send({ ok: true });
        expect(res.status).toBe(404);
      }
    );

    it('undo of an unknown or traversal id is 404', async () => {
      await scanned();
      expect(
        (await request(app).post('/knowledge/history/..%2F..%2Fx/undo')).status
      ).toBe(404);
    });
  });

  describe('another workspace', () => {
    it('cannot see or decide the findings scanned in another workspace', async () => {
      const findings = await scanned();
      userId = 'user-2';
      const seen = (await request(app).get('/knowledge/findings'))
        .body as Finding[];
      const decided = await request(app)
        .post(`/knowledge/findings/${findings[0]!.id}/decision`)
        .send({ optionId: findings[0]!.options[0]!.id });
      expect(seen).toEqual([]);
      expect(decided.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('numbers that must add up', () => {
    it("the summary's tokens per prompt equal the average of the measured parts /cost shows for each repo", async () => {
      await scanned();
      const summary = (await request(app).get('/knowledge/summary'))
        .body as KnowledgeSummary;
      const snapshot = fixtureSnapshot('multi');
      for (const agent of snapshot.agents as AgentId[]) {
        const repos = [
          ...new Set(
            snapshot.context
              .filter((c) => c.agent === agent)
              .map((c) => c.repoId)
          ),
        ];
        if (repos.length === 0) continue;
        const totals: number[] = [];
        for (const repoId of repos) {
          const res = await request(app).get(
            `/knowledge/cost?agent=${agent}&repoId=${encodeURIComponent(repoId)}`
          );
          expect(res.status).toBe(200);
          const cost = res.body as CostResponse;
          totals.push(
            cost.parts
              .filter((p) => p.measured && p.tokens !== null)
              .reduce((sum, p) => sum + (p.tokens ?? 0), 0)
          );
        }
        const average = Math.round(
          totals.reduce((a, b) => a + b, 0) / totals.length
        );
        expect({ agent, tokens: summary.tokensPerPrompt[agent] }).toEqual({
          agent,
          tokens: average,
        });
      }
    });
  });

  describe('a big snapshot', () => {
    it('builds 4,000 rules with 384-wide vectors in under 20 seconds', async () => {
      const base = fixtureSnapshot('multi');
      const items: KnowledgeItem[] = Array.from({ length: 4000 }, (_, n) => ({
        id: n.toString(16).padStart(40, '0'),
        text: `Rule number ${n} about module m${n % 97} and the thing t${n % 13}`,
        source: {
          kind: 'claude-md',
          path: `/Users/dev/code/r${n % 20}/CLAUDE.md`,
          line: n + 1,
        },
        repoId: base.repos[n % base.repos.length]!.id,
        loadedBy: ['claude'],
        heading: null,
        writtenAt: null,
      }));
      let seed = 7;
      const random = (): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648 - 0.5;
      };
      harbor.embed = async (texts: string[]) =>
        texts.map(() => {
          const v = Array.from({ length: 384 }, random);
          const norm = Math.hypot(...v);
          return v.map((x) => x / norm);
        });
      const snapshot: KnowledgeSnapshot = {
        ...base,
        items,
        broken: [],
        stale: [],
      };
      const started = Date.now();
      const res = await request(app).post('/knowledge/snapshot').send(snapshot);
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(20_000);
    }, 120_000);
  });
});
