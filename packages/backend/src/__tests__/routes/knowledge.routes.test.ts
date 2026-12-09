/**
 * The `/v1/knowledge` routes, end to end on the shared fixtures: a snapshot is
 * stored and checked, every read route answers in the contract's shapes, and
 * a decision applies its Harbor side, hands back its file side, and lands in
 * History with what undoes it. Harbor's database side is a fake; the store
 * writes to a scratch data folder.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';

import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import request from 'supertest';

import {
  appliedResponseSchema,
  costResponseSchema,
  decisionResponseSchema,
  type Finding,
  findingListSchema,
  editAppliedResponseSchema,
  itemRelocateResponseSchema,
  type HistoryEntry,
  historyEntrySchema,
  itemEditResponseSchema,
  type ItemWriteResponse,
  itemWriteResponseSchema,
  knowledgeItemViewSchema,
  type KnowledgeItem,
  type KnowledgeItemView,
  type KnowledgeSnapshot,
  knowledgeSummarySchema,
  mapResponseSchema,
  snapshotResponseSchema,
  undoResponseSchema,
} from '@/knowledge/contract';
import { harborItemId } from '@/knowledge/harbor-rules';
import {
  EDIT_TTL_MS,
  EXPIRED_KEEP_MS,
  KnowledgeService,
} from '@/knowledge/knowledge.service';
import { errorHandler } from '@/middleware/error-handler';
import { createKnowledgeRouter } from '@/routes/knowledge.routes';

import {
  type FakeHarbor,
  fakeHarbor,
  fixtureOrigin,
  fixtureSnapshot,
  scratchHome,
  withFiles,
} from '../knowledge/helpers';
import { loopbackServers } from '../helpers/loopback';

/** A request not yet sent. */
type Pending = ReturnType<ReturnType<typeof request>['post']>;

const AGENTS_MD = '/Users/dev/code/shop-web/AGENTS.md';
const AGENTS_TEXT =
  '# shop-web\n## Setup\n- Node 20 is the supported runtime\n\n## Checks\n- Run the type check with pnpm typecheck before a commit\n- Every bug fix ships with a test that failed before it\n## Tooling\n- Package manager: pnpm (not npm, not yarn)\n';

function buildApp(harbor: FakeHarbor, signedIn = true): Express {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (signedIn) {
      Object.assign(req, { user: { id: 'user-1', email: 'dev@example.com' } });
    }
    next();
  });
  app.use('/knowledge', createKnowledgeRouter(new KnowledgeService(harbor)));
  app.use(errorHandler);
  return app;
}

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

describe('/v1/knowledge', () => {
  let home: ReturnType<typeof scratchHome>;
  let harbor: FakeHarbor;
  let app: Server;

  beforeEach(async () => {
    // Every kind, including those still hidden behind the precision flag.
    process.env.HARBOR_KNOWLEDGE_ALL_KINDS = '1';
    home = scratchHome();
    harbor = fakeHarbor();
    app = await serve(buildApp(harbor));
  });

  afterEach(() => home.restore());

  const post = (snapshot: object): Pending =>
    request(app).post('/knowledge/snapshot').send(snapshot);

  const decide = (id: string, optionId: string): Pending =>
    request(app).post(`/knowledge/findings/${id}/decision`).send({ optionId });

  async function findings(query = ''): Promise<Finding[]> {
    const res = await request(app).get(`/knowledge/findings${query}`);
    expect(res.status).toBe(200);
    return findingListSchema.parse(res.body);
  }

  async function one(match: (f: Finding) => boolean): Promise<Finding> {
    const found = (await findings()).find(match);
    if (!found) throw new Error('no such finding');
    return found;
  }

  describe('before the first scan', () => {
    it('answers empty lists, and 404 for cost and map', async () => {
      expect((await request(app).get('/knowledge/items')).body).toEqual([]);
      expect(await findings()).toEqual([]);
      expect((await request(app).get('/knowledge/history')).body).toEqual([]);
      expect((await request(app).get('/knowledge/cost')).status).toBe(404);
      expect((await request(app).get('/knowledge/map')).status).toBe(404);
    });

    it('answers an empty summary, not a 404', async () => {
      const res = await request(app).get('/knowledge/summary');
      expect(res.status).toBe(200);
      expect(knowledgeSummarySchema.parse(res.body)).toEqual({
        takenAt: null,
        agents: [],
        repos: [],
        sessions: { count: 0, days: 0, byAgent: {} },
        items: 0,
        findingsOpen: 0,
        tokensPerPrompt: {},
        tokensAfterCut: {},
      });
    });

    it('answers 404 for a decision on a finding that does not exist', async () => {
      expect((await decide('nope', 'x')).status).toBe(404);
    });
  });

  describe('POST /snapshot', () => {
    it('stores the snapshot in the data folder and answers the open findings', async () => {
      const res = await post(fixtureSnapshot('multi'));
      expect(res.status).toBe(200);
      const { findings: count } = snapshotResponseSchema.parse(res.body);
      expect(count).toBe((await findings()).length);
      expect(count).toBeGreaterThan(5);
      const stored = join(
        home.dir,
        '.harbor',
        'data',
        'knowledge',
        'ws-ws-test',
        'snapshot.json'
      );
      expect(existsSync(stored)).toBe(true);
      expect(JSON.parse(readFileSync(stored, 'utf8'))).toMatchObject({
        version: 1,
      });
    });

    it('refuses a snapshot that breaks the contract', async () => {
      const res = await post({
        ...fixtureSnapshot('solo'),
        // An agent the contract does not know (Gemini and OpenCode are known now).
        agents: ['windsurf'],
      });
      expect(res.status).toBe(400);
    });

    it('refuses a request with no signed-in person', async () => {
      const res = await request(await serve(buildApp(harbor, false)))
        .post('/knowledge/snapshot')
        .send(fixtureSnapshot('solo'));
      expect(res.status).toBe(401);
    });

    it('keeps a decided finding decided when the next scan finds it again', async () => {
      await post(fixtureSnapshot('multi'));
      const share = await one((f) => f.kind === 'share');
      await decide(share.id, 'keep');
      const res = await post(fixtureSnapshot('multi'));
      expect((await one((f) => f.id === share.id)).status).toBe('done');
      expect(res.body).toEqual({
        findings: (await findings('?status=open')).length,
      });
    });

    it('counts how often agents applied a Harbor rule, and leaves file rules unmeasured', async () => {
      harbor.live.push({
        id: 'conv1',
        text: 'Run migrations with the deploy script',
        createdAt: new Date('2026-11-01T00:00:00Z'),
        origins: null,
      });
      harbor.citations = async () => [
        { atomIds: ['ka_conv_conv1'], at: new Date('2026-12-01T00:00:00Z') },
        {
          atomIds: ['ka_conv_conv1', 'ka_conv_other'],
          at: new Date('2026-11-30T00:00:00Z'),
        },
      ];
      await post(fixtureSnapshot('solo'));
      const items = knowledgeItemViewSchema
        .array()
        .parse((await request(app).get('/knowledge/items')).body);
      expect(
        items.find((i) => i.source.path === 'harbor:conv1')?.usedCount
      ).toBe(2);
      expect(
        items.find((i) => i.source.kind === 'claude-md')?.usedCount
      ).toBeNull();
    });
  });

  describe('read routes', () => {
    beforeEach(async () => {
      await post(fixtureSnapshot('multi'));
    });

    it('GET /items answers topics and broken counts, and a repo with the machine-wide items', async () => {
      const items = knowledgeItemViewSchema
        .array()
        .parse((await request(app).get('/knowledge/items')).body);
      const pnpm = items.find(
        (i) => i.text === 'Use pnpm. Never run npm install in this repo.'
      );
      expect(pnpm).toMatchObject({
        topic: 'Tooling',
        brokenCount: 4,
        usedCount: null,
      });
      const api = knowledgeItemViewSchema
        .array()
        .parse(
          (await request(app).get('/knowledge/items?repoId=shop-api')).body
        );
      expect(api.length).toBeGreaterThan(0);
      for (const item of api) expect([null, 'shop-api']).toContain(item.repoId);
    });

    it('GET /findings filters by repo and status, and refuses an unknown status', async () => {
      const api = await findings('?repoId=shop-api');
      expect(api.length).toBeGreaterThan(0);
      for (const f of api) expect(f.repoId).toBe('shop-api');
      expect(await findings('?status=done')).toEqual([]);
      expect(
        (await request(app).get('/knowledge/findings?status=later')).status
      ).toBe(400);
    });

    it('GET /cost answers the first agent, its parts and Harbor prompt numbers', async () => {
      const cost = costResponseSchema.parse(
        (await request(app).get('/knowledge/cost')).body
      );
      expect(cost.agent).toBe('claude');
      expect(cost.harbor).toEqual({
        averageTokens: 120,
        prompts: 40,
        promptsWithNone: 6,
      });
      const claudeMd = cost.parts.find((p) => p.label === 'CLAUDE.md');
      expect(claudeMd?.findingId).toMatch(/^cost-/);
      expect(claudeMd?.usedPercent).toBeNull();
      const cursor = costResponseSchema.parse(
        (await request(app).get('/knowledge/cost?agent=cursor')).body
      );
      expect(
        cursor.parts.find((p) => p.label === 'MCP tool lists')
      ).toMatchObject({ measured: false, tokens: null });
      expect(
        (await request(app).get('/knowledge/cost?agent=codex&repoId=docs'))
          .status
      ).toBe(404);
    });

    it('GET /cost counts only what a cut really removes, and nothing once the cut is closed', async () => {
      const cost = async (): Promise<{ before: number; after: number }> =>
        costResponseSchema.parse(
          (await request(app).get('/knowledge/cost')).body
        ).cut;
      // The long CLAUDE.md cut to under a page; skills and notes in full.
      expect(await cost()).toEqual({ before: 7974, after: 4751 });
      const card = await one(
        (f) => f.kind === 'cost' && f.options.some((o) => o.id === 'cut')
      );
      expect((await decide(card.id, 'keep')).status).toBe(200);
      expect(await cost()).toEqual({ before: 7974, after: 7974 });
    });

    it('GET /map has the agents at the corners and counts each topic per corner', async () => {
      const map = mapResponseSchema.parse(
        (await request(app).get('/knowledge/map')).body
      );
      expect(map.repoId).toBe('shop-web');
      expect(map.corners.map((c) => c.id)).toEqual([
        'claude',
        'codex',
        'cursor',
        'copilot',
      ]);
      const testing = map.coverage.filter((c) => c.topic === 'Testing');
      expect(testing.find((c) => c.corner === 'claude')?.count).toBeGreaterThan(
        0
      );
      expect(
        (await request(app).get('/knowledge/map?repoId=nope')).status
      ).toBe(404);
    });

    it('GET /summary answers agents, sessions, counts and tokens per prompt', async () => {
      const snapshot = fixtureSnapshot('multi');
      const summary = knowledgeSummarySchema.parse(
        (await request(app).get('/knowledge/summary')).body
      );
      expect(summary).toMatchObject({
        takenAt: snapshot.takenAt,
        agents: ['claude', 'codex', 'cursor', 'copilot'],
        repos: snapshot.repos.map(({ id, name }) => ({ id, name })),
        sessions: snapshot.sessions,
        items: snapshot.items.length,
        findingsOpen: (await findings('?status=open')).length,
      });
      // Sessions per repo per agent reach the summary as the CLI sent them.
      expect(snapshot.sessions.byRepo).toBeDefined();
      expect(summary.sessions.byRepo).toEqual(snapshot.sessions.byRepo);
      expect(summary.sessions.lastAt).toEqual(snapshot.sessions.lastAt);
      // Every measured part; the MCP tool lists are not measured.
      expect(summary.tokensPerPrompt.claude).toBe(7974);
      // Only the long CLAUDE.md has a cut; skills and notes count in full.
      expect(summary.tokensAfterCut.claude).toBe(4751);
      // Copilot reads no file Harbor can cut: nothing changes.
      expect(summary.tokensAfterCut.copilot).toBe(
        summary.tokensPerPrompt.copilot
      );
    });

    it('GET /map has sources at the corners with one agent', async () => {
      await post(fixtureSnapshot('solo'));
      const map = mapResponseSchema.parse(
        (await request(app).get('/knowledge/map')).body
      );
      expect(map.corners.length).toBeGreaterThan(1);
      expect(map.corners.every((c) => c.type === 'source')).toBe(true);
    });
  });

  describe('decisions', () => {
    it('applies a guardrail at once, closes the finding and writes History', async () => {
      await post(fixtureSnapshot('multi'));
      const broken = await one((f) => f.kind === 'broken');
      const res = await decide(broken.id, 'block');
      expect(decisionResponseSchema.parse(res.body)).toEqual({ changes: [] });
      expect(harbor.guardrails).toEqual([
        expect.objectContaining({
          input: expect.objectContaining({
            pattern: 'npm install',
            mode: 'block',
          }) as unknown,
          repo: 'shop-web',
        }),
      ]);
      expect((await one((f) => f.id === broken.id)).status).toBe('done');
      const history = historyEntrySchema
        .array()
        .parse((await request(app).get('/knowledge/history')).body);
      expect(history[0]).toMatchObject({
        findingId: broken.id,
        undo: [],
        undoneAt: null,
      });
      expect(history[0]?.summary).toMatch(/^Block npm install: /);
      // `/applied` after a decision with nothing to write answers the same entry.
      const applied = await request(app)
        .post(`/knowledge/findings/${broken.id}/applied`)
        .send({ ok: true });
      expect(appliedResponseSchema.parse(applied.body)).toEqual({
        status: 'done',
        historyId: history[0]?.id,
      });
    });

    it('hands back file changes, and records them with their undo once applied', async () => {
      await post(
        withFiles(fixtureSnapshot('multi'), { [AGENTS_MD]: AGENTS_TEXT })
      );
      const stale = await one((f) => f.kind === 'stale');
      const after = AGENTS_TEXT.replace('Node 20', 'Node 24');
      const { changes } = decisionResponseSchema.parse(
        (await decide(stale.id, 'update')).body
      );
      expect(changes).toEqual([
        { type: 'file-edit', path: AGENTS_MD, before: AGENTS_TEXT, after },
      ]);
      expect((await one((f) => f.id === stale.id)).status).toBe('open');

      const applied = await request(app)
        .post(`/knowledge/findings/${stale.id}/applied`)
        .send({ ok: true });
      const { status, historyId } = appliedResponseSchema.parse(applied.body);
      expect(status).toBe('done');
      const [entry] = historyEntrySchema
        .array()
        .parse((await request(app).get('/knowledge/history')).body);
      expect(entry?.id).toBe(historyId);
      expect(entry?.undo).toEqual([
        {
          type: 'file-edit',
          path: AGENTS_MD,
          before: after,
          after: AGENTS_TEXT,
        },
      ]);
    });

    it('leaves the finding open with no history when the desktop app could not write', async () => {
      await post(
        withFiles(fixtureSnapshot('multi'), { [AGENTS_MD]: AGENTS_TEXT })
      );
      const stale = await one((f) => f.kind === 'stale');
      await decide(stale.id, 'remove');
      const failed = await request(app)
        .post(`/knowledge/findings/${stale.id}/applied`)
        .send({ ok: false, error: 'The file changed on disk.' });
      expect(failed.body).toEqual({ status: 'open', historyId: null });
      expect((await request(app).get('/knowledge/history')).body).toEqual([]);
      // Nothing waits any more: choose again.
      const again = await request(app)
        .post(`/knowledge/findings/${stale.id}/applied`)
        .send({ ok: true });
      expect(again.status).toBe(409);
    });

    it('writes a share group into the files the other agents read, and nothing to Harbor', async () => {
      await post(fixtureSnapshot('multi'));
      const share = await one(
        (f) =>
          f.kind === 'share' &&
          f.evidence.some((e) => e.text.startsWith('Money is stored in cents'))
      );
      const res = await decide(share.id, 'send');
      expect(
        res.body.changes.map((c: { type: string; path: string }) => [
          c.type,
          c.path,
        ])
      ).toEqual([
        // Cursor's and Copilot's own rules move out of their files: both
        // agents read AGENTS.md, where the give writes them, so leaving a
        // copy behind would have them read each rule twice.
        ['file-edit', '/Users/dev/code/shop-web/.cursor/rules/tooling.mdc'],
        [
          'file-edit',
          '/Users/dev/code/shop-web/.github/copilot-instructions.md',
        ],
        ['file-edit', '/Users/dev/code/shop-web/AGENTS.md'],
        ['file-edit', '/Users/dev/code/shop-web/CLAUDE.md'],
      ]);
      const after = (path: string): string =>
        (res.body.changes as { path: string; after: string }[]).find(
          (c) => c.path === path
        )?.after ?? '';
      const agentsMd = after('/Users/dev/code/shop-web/AGENTS.md');
      expect(agentsMd).toContain(
        '- Money is stored in cents as integers, never floats'
      );
      // Nothing moved is lost: every line taken out lands in AGENTS.md.
      for (const moved of [
        'Always use pnpm for installs',
        'Run pnpm lint before a commit',
        'Write TypeScript, never plain JavaScript',
        'Run the tests with jest: npm run test',
      ]) {
        expect(agentsMd).toContain(`- ${moved}`);
      }
      expect(harbor.rules).toEqual([]);
    });

    it('sends a share group to Harbor, scoped to its repo, when Harbor cannot write its files', async () => {
      await post(fixtureSnapshot('multi'));
      const share = await one(
        (f) => f.kind === 'share' && f.repoId === 'shop-api'
      );
      await decide(share.id, 'send');
      expect(harbor.rules.length).toBeGreaterThan(0);
      expect(harbor.rules.every((r) => r.repo === 'shop-api')).toBe(true);
    });

    it('takes back what it made when one Harbor-side change fails', async () => {
      await post(fixtureSnapshot('multi'));
      // shop-api's files are not in the fixture: its card sends to Harbor.
      const share = await one(
        (f) => f.kind === 'share' && f.repoId === 'shop-api'
      );
      let calls = 0;
      const create = harbor.createRule;
      harbor.createRule = async (actor, text, repo) => {
        calls += 1;
        if (calls === 3) throw new Error('rule write failed');
        return create(actor, text, repo);
      };
      expect((await decide(share.id, 'send')).status).toBe(500);
      expect(harbor.rules).toHaveLength(2);
      expect(harbor.rules.every((r) => r.retired)).toBe(true);
      expect((await one((f) => f.id === share.id)).status).toBe('open');
    });

    it('refuses an unknown option, a second decision, and an apply with nothing chosen', async () => {
      await post(fixtureSnapshot('multi'));
      const [first, second] = await findings();
      if (!first || !second) throw new Error('fixture has too few findings');
      expect((await decide(first.id, 'nope')).status).toBe(400);
      expect(
        (
          await request(app)
            .post(`/knowledge/findings/${first.id}/decision`)
            .send({})
        ).status
      ).toBe(400);
      const none = first.options.find((o) =>
        o.changes.every((c) => c.type === 'none')
      );
      expect((await decide(first.id, none?.id ?? '')).status).toBe(200);
      expect((await decide(first.id, none?.id ?? '')).status).toBe(409);
      const applied = (body: object): Pending =>
        request(app)
          .post(`/knowledge/findings/${second.id}/applied`)
          .send(body);
      expect((await applied({ ok: true })).status).toBe(409);
      expect((await applied({ error: 'x' })).status).toBe(400);
    });
  });
  describe('POST /findings/:id/skip', () => {
    const skip = (id: string, skipped: unknown): Pending =>
      request(app).post(`/knowledge/findings/${id}/skip`).send({ skipped });

    it('takes a card off the open list, keeps it off after a rescan, and Undo puts it back', async () => {
      await post(fixtureSnapshot('multi'));
      const before = (await findings('?status=open')).length;
      const [first] = await findings('?status=open');
      if (!first) throw new Error('fixture has no findings');

      const res = await skip(first.id, true);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'skipped' });
      expect((await findings('?status=open')).length).toBe(before - 1);
      // A second click is a no-op, not an error.
      expect((await skip(first.id, true)).status).toBe(200);

      const rescan = await post(fixtureSnapshot('multi'));
      expect(rescan.body).toEqual({ findings: before - 1 });
      expect((await one((f) => f.id === first.id)).status).toBe('skipped');
      // Nothing changed, so nothing is in History.
      expect((await request(app).get('/knowledge/history')).body).toEqual([]);
      // A skipped card takes no choice until it is back.
      expect((await decide(first.id, first.options[0]?.id ?? '')).status).toBe(
        409
      );

      expect((await skip(first.id, false)).body).toEqual({ status: 'open' });
      expect((await findings('?status=open')).length).toBe(before);
    });

    it('refuses a decided card, an unknown one and a bad body', async () => {
      await post(fixtureSnapshot('multi'));
      const broken = await one((f) => f.kind === 'broken');
      await decide(broken.id, 'block');
      expect((await skip(broken.id, true)).status).toBe(409);
      expect((await skip('nope', true)).status).toBe(404);
      expect((await skip(broken.id, 'yes')).status).toBe(400);
    });
  });

  describe('Let me pick', () => {
    const pick = (id: string, body: object): Pending =>
      request(app).post(`/knowledge/findings/${id}/decision`).send(body);

    it('sends only the rules picked, and records how many of all', async () => {
      const snapshot = fixtureSnapshot('multi');
      await post(snapshot);
      const share = await one(
        (f) => f.kind === 'share' && f.repoId === 'shop-web'
      );
      const picked = snapshot.items.filter(
        (i) =>
          [
            'Money is stored in cents as integers, never floats',
            'Name files in kebab-case',
          ].includes(i.text) && i.repoId === 'shop-web'
      );
      expect(picked).toHaveLength(2);
      const res = await pick(share.id, {
        optionId: 'pick',
        itemIds: picked.map((i) => i.id),
      });
      expect(res.status).toBe(200);
      // Only the two picked go into the files, nothing to Harbor.
      const added = res.body.changes.flatMap(
        (c: { type: string; before?: string; after?: string }) =>
          c.type === 'file-edit'
            ? (c.after ?? '')
                .split('\n')
                .slice((c.before ?? '').split('\n').length - 1)
                .filter(Boolean)
            : []
      );
      expect([...new Set(added)].sort()).toEqual(
        picked.map((i) => `- ${i.text}`).sort()
      );
      expect(harbor.rules).toEqual([]);
      await request(app)
        .post(`/knowledge/findings/${share.id}/applied`)
        .send({ ok: true })
        .expect(200);
      const [entry] = historyEntrySchema
        .array()
        .parse((await request(app).get('/knowledge/history')).body);
      expect(entry?.summary).toMatch(/^Sent 2 of 152 rules: /);
    });

    it('refuses pick with no rules, a rule outside the finding, and narrowing a file change', async () => {
      const snapshot = withFiles(fixtureSnapshot('multi'), {
        [AGENTS_MD]: AGENTS_TEXT,
      });
      await post(snapshot);
      const share = await one(
        (f) => f.kind === 'share' && f.repoId === 'shop-web'
      );
      expect((await pick(share.id, { optionId: 'pick' })).status).toBe(400);
      expect(
        (await pick(share.id, { optionId: 'pick', itemIds: [] })).status
      ).toBe(400);
      const outside = snapshot.items.find((i) => i.repoId === 'docs')!;
      expect(
        (await pick(share.id, { optionId: 'pick', itemIds: [outside.id] }))
          .status
      ).toBe(400);
      const stale = await one((f) => f.kind === 'stale');
      const nodeLine = snapshot.items.find((i) =>
        i.text.startsWith('Node 20')
      )!;
      expect(
        (await pick(stale.id, { optionId: 'update', itemIds: [nodeLine.id] }))
          .status
      ).toBe(400);
      expect(harbor.rules).toEqual([]);
      expect((await one((f) => f.id === share.id)).status).toBe('open');
    });
  });

  describe('PATCH /items/:id', () => {
    const edit = (id: string, text: string): Pending =>
      request(app).patch(`/knowledge/items/${id}`).send({ text });

    it('edits a Harbor rule through the rule path, records it, and undo puts it back', async () => {
      harbor.rules.push({
        id: 'rule-1',
        text: 'Run migrations with the deploy script',
        repo: null,
        retired: false,
      });
      await post(fixtureSnapshot('solo'));
      const res = await edit(
        harborItemId('rule-1', 'Run migrations with the deploy script'),
        'Run migrations only with the deploy script'
      );
      expect(res.status).toBe(200);
      const { changes, historyId } = itemEditResponseSchema.parse(res.body);
      expect(changes).toEqual([]);
      expect(res.body.editId).toBeNull();
      expect(harbor.rules[0]?.text).toBe(
        'Run migrations only with the deploy script'
      );
      const items = knowledgeItemViewSchema
        .array()
        .parse((await request(app).get('/knowledge/items')).body);
      expect(items.find((i) => i.source.path === 'harbor:rule-1')?.text).toBe(
        'Run migrations only with the deploy script'
      );

      const undone = await request(app).post(
        `/knowledge/history/${historyId}/undo`
      );
      expect(undone.status).toBe(200);
      expect(undoResponseSchema.parse(undone.body).changes).toEqual([]);
      expect(harbor.rules[0]?.text).toBe(
        'Run migrations with the deploy script'
      );
      const after = knowledgeItemViewSchema
        .array()
        .parse((await request(app).get('/knowledge/items')).body);
      expect(after.find((i) => i.source.path === 'harbor:rule-1')?.text).toBe(
        'Run migrations with the deploy script'
      );
    });

    describe('a rule in a file', () => {
      const after = AGENTS_TEXT.replace('Node 20', 'Node 24');
      const editApplied = (editId: string, body: object): Pending =>
        request(app)
          .post(`/knowledge/items/edits/${editId}/applied`)
          .send(body);

      async function editNodeLine(): Promise<string> {
        const snapshot = withFiles(fixtureSnapshot('multi'), {
          [AGENTS_MD]: AGENTS_TEXT,
        });
        await post(snapshot);
        const nodeLine = snapshot.items.find((i) =>
          i.text.startsWith('Node 20')
        )!;
        const res = await edit(nodeLine.id, 'Node 24 is the supported runtime');
        const body = itemEditResponseSchema.parse(res.body);
        expect(body).toEqual({
          changes: [
            { type: 'file-edit', path: AGENTS_MD, before: AGENTS_TEXT, after },
          ],
          historyId: null,
          editId: expect.any(String) as unknown as string,
        });
        // Nothing is recorded until the app says it wrote the file.
        expect((await request(app).get('/knowledge/history')).body).toEqual([]);
        return body.editId!;
      }

      it('records the edit once the app wrote it, with the reverse edit as its undo', async () => {
        const editId = await editNodeLine();
        const res = await editApplied(editId, { ok: true });
        const { historyId } = editAppliedResponseSchema.parse(res.body);
        const [entry] = historyEntrySchema
          .array()
          .parse((await request(app).get('/knowledge/history')).body);
        expect(entry).toMatchObject({
          id: historyId,
          findingId: null,
          changes: [
            { type: 'file-edit', path: AGENTS_MD, before: AGENTS_TEXT, after },
          ],
          undo: [
            {
              type: 'file-edit',
              path: AGENTS_MD,
              before: after,
              after: AGENTS_TEXT,
            },
          ],
        });
        expect(entry?.summary).toMatch(/^Edited AGENTS\.md: /);
        const items = knowledgeItemViewSchema
          .array()
          .parse((await request(app).get('/knowledge/items')).body);
        expect(items.map((i) => i.text)).toContain(
          'Node 24 is the supported runtime'
        );
        // Reported once only.
        expect((await editApplied(editId, { ok: true })).status).toBe(404);
        // History's undo hands the reverse edit back.
        const undone = await request(app).post(
          `/knowledge/history/${historyId}/undo`
        );
        expect(undoResponseSchema.parse(undone.body).changes).toEqual(
          entry?.undo
        );
      });

      it('records nothing when the app could not write', async () => {
        const editId = await editNodeLine();
        const res = await editApplied(editId, {
          ok: false,
          error: 'file changed',
        });
        expect(editAppliedResponseSchema.parse(res.body)).toEqual({
          historyId: null,
        });
        expect((await request(app).get('/knowledge/history')).body).toEqual([]);
        expect((await editApplied(editId, { ok: true })).status).toBe(404);
      });

      it('refuses a report after the week, takes a late one within it, and refuses a bad body', async () => {
        const now = Date.now();
        const stale = await editNodeLine();
        expect((await editApplied(stale, { error: 'x' })).status).toBe(400);
        const week = jest
          .spyOn(Date, 'now')
          .mockReturnValue(now + EXPIRED_KEEP_MS + 1000);
        try {
          expect((await editApplied(stale, { ok: true })).status).toBe(404);
        } finally {
          week.mockRestore();
        }

        const late = await editNodeLine();
        const hour = jest
          .spyOn(Date, 'now')
          .mockReturnValue(now + EDIT_TTL_MS + 1000);
        try {
          // What the app wrote wins, even after the hour.
          expect((await editApplied(late, { ok: true })).status).toBe(200);
        } finally {
          hour.mockRestore();
        }
        expect(
          (await request(app).get('/knowledge/history')).body
        ).toHaveLength(1);
      });
    });

    it('refuses an unknown rule, the same text, a file it has no text for, and a skill', async () => {
      const snapshot = fixtureSnapshot('multi');
      await post({ ...snapshot, files: undefined });
      expect((await edit('nope', 'x')).status).toBe(404);
      const nodeLine = snapshot.items.find((i) =>
        i.text.startsWith('Node 20')
      )!;
      expect((await edit(nodeLine.id, nodeLine.text)).status).toBe(400);
      expect((await edit(nodeLine.id, 'Node 24 it is')).status).toBe(409);
      expect((await edit(nodeLine.id, '   ')).status).toBe(400);
      const skill = snapshot.items.find((i) => i.source.kind === 'skill')!;
      expect((await edit(skill.id, 'something else')).status).toBe(400);
    });
  });

  describe('POST /history/:id/undo', () => {
    const undo = (id: string): Pending =>
      request(app).post(`/knowledge/history/${id}/undo`);

    async function lastEntryId(): Promise<string> {
      const [entry] = historyEntrySchema
        .array()
        .parse((await request(app).get('/knowledge/history')).body);
      if (!entry) throw new Error('no history');
      return entry.id;
    }

    it('retires the rules and removes the guardrail Harbor made, and opens the finding again', async () => {
      await post(fixtureSnapshot('multi'));
      const share = await one((f) => f.kind === 'share' && f.repoId === 'docs');
      await decide(share.id, 'send');
      const broken = await one((f) => f.kind === 'broken');
      await decide(broken.id, 'block');
      expect(harbor.rules).toHaveLength(2);

      const res = await undo(await lastEntryId());
      expect(undoResponseSchema.parse(res.body).changes).toEqual([]);
      expect(harbor.guardrails[0]?.removed).toBe(true);
      expect(harbor.rules.every((r) => !r.retired)).toBe(true);
      expect((await one((f) => f.id === broken.id)).status).toBe('open');

      const history = historyEntrySchema
        .array()
        .parse((await request(app).get('/knowledge/history')).body);
      const shareEntry = history.find((h) => h.findingId === share.id)!;
      await undo(shareEntry.id);
      expect(harbor.rules.every((r) => r.retired)).toBe(true);
      expect((await undo(shareEntry.id)).status).toBe(409);
      expect((await undo('nope')).status).toBe(404);
    });

    it('hands back the file changes that undo a file edit', async () => {
      await post(
        withFiles(fixtureSnapshot('multi'), { [AGENTS_MD]: AGENTS_TEXT })
      );
      const stale = await one((f) => f.kind === 'stale');
      await decide(stale.id, 'update');
      await request(app)
        .post(`/knowledge/findings/${stale.id}/applied`)
        .send({ ok: true });
      const res = await undo(await lastEntryId());
      expect(undoResponseSchema.parse(res.body).changes).toEqual([
        {
          type: 'file-edit',
          path: AGENTS_MD,
          before: AGENTS_TEXT.replace('Node 20', 'Node 24'),
          after: AGENTS_TEXT,
        },
      ]);
    });

    it('hands the skill settings to the app, and undo puts each back as it was', async () => {
      const settings = `${fixtureSnapshot('multi').repos[0]!.path}/.claude/settings.local.json`;
      await post({
        ...fixtureSnapshot('multi'),
        skills: [
          {
            agent: 'claude',
            name: 'gamma-notes',
            source: 'project',
            path: `${fixtureSnapshot('multi').repos[0]!.path}/.claude/skills/gamma-notes/SKILL.md`,
            plugin: null,
            repoId: 'shop-web',
            tokens: 50,
            uses30: 0,
          },
        ],
      });
      const skills = await one(
        (f) => f.kind === 'cost' && f.evidence[0]?.text === 'gamma-notes'
      );
      const decided = await decide(skills.id, 'off');
      expect(decisionResponseSchema.parse(decided.body).changes).toEqual([
        {
          type: 'skill-setting',
          path: settings,
          skill: 'gamma-notes',
          value: 'off',
          before: null,
        },
      ]);
      await request(app)
        .post(`/knowledge/findings/${skills.id}/applied`)
        .send({ ok: true });
      const res = await undo(await lastEntryId());
      expect(undoResponseSchema.parse(res.body).changes).toEqual([
        {
          type: 'skill-setting',
          path: settings,
          skill: 'gamma-notes',
          value: null,
          before: 'off',
        },
      ]);
    });

    it('keeps what it could not undo, answers 502, and finishes on a second try', async () => {
      await post(fixtureSnapshot('multi'));
      const share = await one((f) => f.kind === 'share' && f.repoId === 'docs');
      await decide(share.id, 'send');
      const retire = harbor.retireRule;
      let failOnce = true;
      harbor.retireRule = async (actor, id) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('retire failed');
        }
        return retire(actor, id);
      };
      const id = await lastEntryId();
      expect((await undo(id)).status).toBe(502);
      expect(harbor.rules.filter((r) => r.retired)).toHaveLength(1);
      expect((await undo(id)).status).toBe(200);
      expect(harbor.rules.every((r) => r.retired)).toBe(true);
    });
  });

  describe("Harbor's own rules", () => {
    const CLAUDE_MD = '/Users/dev/code/shop-web/CLAUDE.md';
    const scanned = (mode: 'multi' | 'solo'): KnowledgeSnapshot => {
      // The scanner never sends Harbor's rules; the backend adds them.
      const snapshot = fixtureSnapshot(mode);
      return {
        ...snapshot,
        items: snapshot.items.filter((i) => i.source.kind !== 'harbor'),
      };
    };

    async function items(): Promise<KnowledgeItemView[]> {
      return knowledgeItemViewSchema
        .array()
        .parse((await request(app).get('/knowledge/items')).body);
    }

    /** A rule in shop-web's CLAUDE.md that no finding but share quotes yet. */
    async function quietRule(): Promise<KnowledgeItem> {
      const quoted = new Set(
        (await findings())
          .filter((f) => f.kind !== 'share')
          .flatMap((f) => f.evidence.map((e) => e.text))
      );
      // A copy in a file no agent reads together with CLAUDE.md makes no
      // card, so it is not quoted, yet a Harbor copy would join it: the
      // rule must be written once in the scan.
      const all = scanned('multi').items;
      const once = (text: string): boolean =>
        all.filter((i) => i.text.toLowerCase() === text.toLowerCase())
          .length === 1;
      const rule = all.find(
        (i) =>
          i.source.path === CLAUDE_MD &&
          i.text.split(' ').length >= 6 &&
          !quoted.has(i.text) &&
          once(i.text)
      );
      if (!rule) throw new Error('no quiet rule in the fixture');
      return rule;
    }

    it('merges the live rules at the scan and on every read', async () => {
      expect((await post(scanned('multi'))).status).toBe(200);
      const paths = (await items())
        .filter((i) => i.source.kind === 'harbor')
        .map((i) => i.source.path)
        .sort();
      expect(paths).toEqual(harbor.live.map((r) => `harbor:${r.id}`).sort());
      const summary = knowledgeSummarySchema.parse(
        (await request(app).get('/knowledge/summary')).body
      );
      expect(summary.items).toBe((await items()).length);

      // Retired in Harbor after the scan: gone from the next read.
      harbor.live = harbor.live.slice(1);
      expect(
        (await items()).filter((i) => i.source.kind === 'harbor')
      ).toHaveLength(harbor.live.length);
    });

    it('scopes a project rule to its repo, and skips one whose repo was not scanned', async () => {
      harbor.live = [
        {
          id: 'conv-web',
          text: 'Keep checkout totals in cents',
          createdAt: new Date('2026-11-01T00:00:00Z'),
          origins: ['git@github.com:example/shop-web.git'],
        },
        {
          id: 'conv-elsewhere',
          text: 'Deploy the mobile app with fastlane',
          createdAt: new Date('2026-11-01T00:00:00Z'),
          origins: ['https://github.com/example/mobile'],
        },
      ];
      await post(scanned('multi'));
      const mine = (await items()).filter((i) => i.source.kind === 'harbor');
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({
        id: harborItemId('conv-web', 'Keep checkout totals in cents'),
        repoId: 'shop-web',
      });
    });

    it('never calls a Harbor rule for another project a double of a file rule', async () => {
      await post(scanned('multi'));
      const rule = await quietRule();
      harbor.live = [
        {
          id: 'conv-api',
          text: rule.text,
          createdAt: new Date('2026-11-01T00:00:00Z'),
          origins: [fixtureOrigin('shop-api')],
        },
      ];
      await post(scanned('multi'));
      expect(
        (await findings()).some(
          (f) =>
            f.kind === 'double' &&
            f.evidence.some((e) => e.path === 'harbor:conv-api')
        )
      ).toBe(false);
    });

    it('never offers to take a file rule out for its Harbor copy, and counts no card for the pair', async () => {
      await post(scanned('multi'));
      const before = knowledgeSummarySchema.parse(
        (await request(app).get('/knowledge/summary')).body
      ).findingsOpen;
      const rule = await quietRule();
      harbor.live = [
        {
          id: 'conv-copy',
          text: rule.text,
          createdAt: new Date('2026-11-01T00:00:00Z'),
          origins: [fixtureOrigin('shop-web')],
        },
      ];
      await post(scanned('multi'));
      // A Harbor rule reaches agents only while Harbor runs, and its copy
      // reaches agents the file does not: neither copy can go, so there is
      // nothing to ask (decided 2026-12-09, real files over Harbor copies).
      const fileOut = (await findings()).filter((f) =>
        f.options.some((o) =>
          o.changes.some((c) => c.type === 'file-edit' && c.path === CLAUDE_MD)
        )
      );
      expect(
        fileOut.some((f) =>
          f.evidence.some((e) => e.path === 'harbor:conv-copy')
        )
      ).toBe(false);
      expect(
        knowledgeSummarySchema.parse(
          (await request(app).get('/knowledge/summary')).body
        ).findingsOpen
      ).toBe(before);
    });

    it('does not offer to share a file rule Harbor already gives every agent', async () => {
      await post(scanned('multi'));
      const share = await one((f) => f.kind === 'share');
      const shared = share.evidence[0]!;
      harbor.live = [
        {
          id: 'conv-shared',
          text: shared.text,
          createdAt: new Date('2026-11-01T00:00:00Z'),
          origins: null,
        },
      ];
      await post(scanned('multi'));
      const after = await one((f) => f.kind === 'share');
      expect(after.evidence.map((e) => e.text)).not.toContain(shared.text);
      expect(after.evidence).toHaveLength(share.evidence.length - 1);
    });

    it('counts uses of a Harbor rule no agent applied as zero', async () => {
      harbor.live = [
        {
          id: 'conv-idle',
          text: 'Name feature flags after the team that owns them',
          createdAt: new Date('2026-09-01T00:00:00Z'),
          origins: null,
        },
      ];
      await post(scanned('solo'));
      expect(
        (await items()).find((i) => i.source.path === 'harbor:conv-idle')
          ?.usedCount
      ).toBe(0);
    });
  });

  describe('adding, removing and moving rules', () => {
    const CLAUDE_MD = '/Users/dev/code/shop-web/CLAUDE.md';
    const PNPM = 'Use pnpm. Never run npm install in this repo.';
    const NODE = 'Node 20 is the supported runtime';

    async function items(): Promise<KnowledgeItemView[]> {
      return knowledgeItemViewSchema
        .array()
        .parse((await request(app).get('/knowledge/items')).body);
    }
    async function itemNamed(
      text: string,
      path?: string
    ): Promise<KnowledgeItemView> {
      const found = (await items()).find(
        (i) => i.text === text && (path === undefined || i.source.path === path)
      );
      if (!found) throw new Error(`no item ${text}`);
      return found;
    }
    async function history(): Promise<HistoryEntry[]> {
      return historyEntrySchema
        .array()
        .parse((await request(app).get('/knowledge/history')).body);
    }
    const applied = (editId: string, ok = true): Pending =>
      request(app)
        .post(`/knowledge/items/edits/${editId}/applied`)
        .send(ok ? { ok } : { ok, error: 'disk full' });
    const undo = (id: string): Pending =>
      request(app).post(`/knowledge/history/${id}/undo`);
    const written = (res: { body: unknown }): ItemWriteResponse =>
      itemWriteResponseSchema.parse(res.body);
    const fileOf = (path: string): string =>
      fixtureSnapshot('multi').files!.find((f) => f.path === path)!.text;

    beforeEach(async () => {
      await post(fixtureSnapshot('multi'));
    });

    it('adds a rule to Harbor for one project, and undo retires it', async () => {
      const res = written(
        await request(app)
          .post('/knowledge/items')
          .send({
            text: 'Prices are shown with two decimals',
            target: { kind: 'harbor', repoId: 'shop-web' },
          })
      );
      expect(res).toMatchObject({ changes: [], editId: null });
      expect(harbor.rules).toEqual([
        {
          id: 'rule-1',
          text: 'Prices are shown with two decimals',
          repo: 'shop-web',
          retired: false,
        },
      ]);
      const added = await itemNamed('Prices are shown with two decimals');
      expect(added).toMatchObject({ repoId: 'shop-web' });
      expect((await history())[0]?.summary).toBe(
        'Added "Prices are shown with two decimals" to Harbor'
      );
      expect((await undo(res.historyId!)).status).toBe(200);
      expect(harbor.rules[0]?.retired).toBe(true);
    });

    it('adds a rule under a heading of a scanned file, records it once written, and undo hands back the reverse', async () => {
      const AGENTS = '/Users/dev/code/shop-web/AGENTS.md';
      const res = written(
        await request(app)
          .post('/knowledge/items')
          .send({
            text: 'Run pnpm test before a push',
            target: { kind: 'file', path: AGENTS, section: 'Checks' },
          })
      );
      expect(res.historyId).toBeNull();
      expect(res.changes).toEqual([
        {
          type: 'file-edit',
          path: AGENTS,
          before: fileOf(AGENTS),
          after: fileOf(AGENTS).replace(
            '- Every bug fix ships with a test that failed before it\n',
            '- Every bug fix ships with a test that failed before it\n- Run pnpm test before a push\n'
          ),
        },
      ]);
      const done = editAppliedResponseSchema.parse(
        (await applied(res.editId!)).body
      );
      expect(done.historyId).not.toBeNull();
      const added = await itemNamed('Run pnpm test before a push', AGENTS);
      expect(added.source.line).toBe(8);
      expect(added.heading).toBe('Checks');
      // The rules below it moved down a line and can still be edited.
      expect(
        (await itemNamed('Package manager: pnpm (not npm, not yarn)', AGENTS))
          .source.line
      ).toBe(10);
      const undone = undoResponseSchema.parse(
        (await undo(done.historyId!)).body
      );
      expect(undone.changes).toEqual([
        {
          type: 'file-edit',
          path: AGENTS,
          before:
            res.changes[0]!.type === 'file-edit' ? res.changes[0]!.after : '',
          after: fileOf(AGENTS),
        },
      ]);
    });

    it('refuses a file the last scan did not read', async () => {
      const res = await request(app)
        .post('/knowledge/items')
        .send({
          text: 'Anything',
          target: { kind: 'file', path: '/Users/dev/code/shop-web/NOTES.md' },
        });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('NOTES.md is not one');
    });

    it('retires a Harbor rule on delete, and undo makes it live again', async () => {
      const rule = (await items()).find((i) => i.source.kind === 'harbor')!;
      const res = written(
        await request(app).delete(`/knowledge/items/${rule.id}`)
      );
      expect(res.changes).toEqual([]);
      expect((await items()).some((i) => i.id === rule.id)).toBe(false);
      expect((await undo(res.historyId!)).status).toBe(200);
      expect((await items()).some((i) => i.id === rule.id)).toBe(true);
    });

    it('removes a rule from its file, and the line goes from the list once written', async () => {
      const rule = await itemNamed(PNPM, CLAUDE_MD);
      const res = written(
        await request(app).delete(`/knowledge/items/${rule.id}`)
      );
      const [change] = res.changes;
      expect(change).toMatchObject({ type: 'file-edit', path: CLAUDE_MD });
      if (change?.type !== 'file-edit') throw new Error('no file edit');
      expect(change.after).not.toContain(PNPM);
      expect(change.before.split('\n').length - 1).toBe(
        change.after.split('\n').length
      );
      await applied(res.editId!);
      expect((await items()).some((i) => i.id === rule.id)).toBe(false);
      const [entry] = await history();
      expect(entry?.summary).toBe(
        'Removed "Use pnpm. Never run npm install in..." from CLAUDE.md'
      );
      expect(entry?.undo).toEqual([
        {
          type: 'file-edit',
          path: CLAUDE_MD,
          before: change.after,
          after: change.before,
        },
      ]);
    });

    it('deletes a Claude memory note, and undo writes it back', async () => {
      const note = (await items()).find(
        (i) => i.source.kind === 'claude-memory'
      )!;
      const res = written(
        await request(app).delete(`/knowledge/items/${note.id}`)
      );
      expect(res.changes).toEqual([
        { type: 'file-delete', path: note.source.path },
      ]);
      await applied(res.editId!);
      expect((await items()).some((i) => i.id === note.id)).toBe(false);
      const [entry] = await history();
      expect(entry?.undo).toEqual([
        {
          type: 'file-edit',
          path: note.source.path,
          before: '',
          after: fileOf(note.source.path),
        },
      ]);
    });

    it('refuses to delete a skill', async () => {
      const skill = (await items()).find((i) => i.source.kind === 'skill')!;
      const res = await request(app).delete(`/knowledge/items/${skill.id}`);
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('skills card');
    });

    it('moves a file rule into Harbor as one History entry, and undo takes both back', async () => {
      const rule = await itemNamed(PNPM, CLAUDE_MD);
      const res = written(
        await request(app)
          .post(`/knowledge/items/${rule.id}/move`)
          .send({ to: { kind: 'harbor', repoId: 'shop-web' } })
      );
      expect(harbor.rules).toEqual([
        { id: 'rule-1', text: PNPM, repo: 'shop-web', retired: false },
      ]);
      expect(res.changes).toHaveLength(1);
      const done = editAppliedResponseSchema.parse(
        (await applied(res.editId!)).body
      );
      const entries = await history();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.summary).toBe(
        'Moved "Use pnpm. Never run npm install in..." from CLAUDE.md to Harbor'
      );
      expect(entries[0]?.changes[0]).toEqual({
        type: 'harbor-rule',
        text: PNPM,
        repoId: 'shop-web',
      });
      const moved = (await items()).filter((i) => i.text === PNPM);
      expect(moved.map((i) => i.source.kind)).toContain('harbor');
      expect(moved.some((i) => i.source.path === CLAUDE_MD)).toBe(false);
      const undone = undoResponseSchema.parse(
        (await undo(done.historyId!)).body
      );
      expect(harbor.rules[0]?.retired).toBe(true);
      expect(undone.changes).toHaveLength(1);
    });

    it('takes back the Harbor side when the app could not write the file', async () => {
      const rule = await itemNamed(PNPM, CLAUDE_MD);
      const res = written(
        await request(app)
          .post(`/knowledge/items/${rule.id}/move`)
          .send({ to: { kind: 'harbor', repoId: null } })
      );
      const done = editAppliedResponseSchema.parse(
        (await applied(res.editId!, false)).body
      );
      expect(done.historyId).toBeNull();
      expect(harbor.rules.every((r) => r.retired)).toBe(true);
      expect(await history()).toEqual([]);
    });

    it('moves a rule between files as two edits in one change', async () => {
      const AGENTS = '/Users/dev/code/shop-web/AGENTS.md';
      const rule = await itemNamed(PNPM, CLAUDE_MD);
      const res = written(
        await request(app)
          .post(`/knowledge/items/${rule.id}/move`)
          .send({ to: { kind: 'file', path: AGENTS } })
      );
      expect(
        res.changes.map((c) => c.type === 'file-edit' && c.path).sort()
      ).toEqual([AGENTS, CLAUDE_MD].sort());
      const toAgents = res.changes.find(
        (c) => c.type === 'file-edit' && c.path === AGENTS
      );
      expect(
        toAgents?.type === 'file-edit' && toAgents.after.endsWith(`- ${PNPM}\n`)
      ).toBe(true);
    });

    it('refuses a write when the file changed since the scan', async () => {
      const snapshot = fixtureSnapshot('multi');
      await post({
        ...snapshot,
        files: snapshot.files!.map((f) =>
          f.path === CLAUDE_MD
            ? { ...f, text: f.text.replace(PNPM, 'Use yarn.') }
            : f
        ),
      });
      const rule = await itemNamed(PNPM, CLAUDE_MD);
      const res = await request(app).delete(`/knowledge/items/${rule.id}`);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('changed since the last scan');
    });

    it('removes many rules as one change with one edit per file, and undo brings back all of them', async () => {
      const AGENTS = '/Users/dev/code/shop-web/AGENTS.md';
      const picked = [
        await itemNamed(PNPM, CLAUDE_MD),
        (await items()).filter((i) => i.source.path === CLAUDE_MD)[1]!,
        await itemNamed(NODE, AGENTS),
        (await items()).find((i) => i.source.kind === 'harbor')!,
      ];
      const res = written(
        await request(app)
          .post('/knowledge/items/bulk')
          .send({ ids: picked.map((i) => i.id), action: 'delete' })
      );
      expect(
        res.changes.map((c) => c.type === 'file-edit' && c.path).sort()
      ).toEqual([AGENTS, CLAUDE_MD].sort());
      const done = editAppliedResponseSchema.parse(
        (await applied(res.editId!)).body
      );
      const left = new Set((await items()).map((i) => i.id));
      expect(picked.some((i) => left.has(i.id))).toBe(false);
      expect(await history()).toHaveLength(1);
      expect((await history())[0]?.summary).toBe('Removed 4 rules');
      await undo(done.historyId!);
      expect((await items()).some((i) => i.id === picked[3]!.id)).toBe(true);
    });

    it('moves a mixed pick to Harbor, leaving the rules already there', async () => {
      const harborRule = (await items()).find(
        (i) => i.source.kind === 'harbor' && i.repoId === null
      )!;
      const rule = await itemNamed(PNPM, CLAUDE_MD);
      const res = written(
        await request(app)
          .post('/knowledge/items/bulk')
          .send({
            ids: [rule.id, harborRule.id],
            action: 'move',
            to: { kind: 'harbor', repoId: null },
          })
      );
      expect(harbor.rules.map((r) => r.text)).toEqual([PNPM]);
      expect(res.changes).toHaveLength(1);
    });

    it('refuses a bulk move with no target, and more than 500 rules', async () => {
      const noTarget = await request(app)
        .post('/knowledge/items/bulk')
        .send({ ids: ['a'], action: 'move' });
      expect(noTarget.status).toBe(400);
      const tooMany = await request(app)
        .post('/knowledge/items/bulk')
        .send({
          ids: Array.from({ length: 501 }, (_, i) => `id-${i}`),
          action: 'delete',
        });
      expect(tooMany.status).toBe(400);
    });

    it('gives a rule to every agent through /items/relocate, and refuses a bad target', async () => {
      const rule = (await items()).find(
        (i) => i.source.kind !== 'harbor' && i.text === PNPM
      )!;
      const res = await request(app)
        .post('/knowledge/items/relocate')
        .send({ ids: [rule.id], to: { kind: 'own-project' }, widen: true });
      expect(res.status).toBe(200);
      const body = itemRelocateResponseSchema.parse(res.body);
      expect(body.summary).toMatch(/to every agent$/);
      expect(harbor.rules.map((r) => r.text)).toEqual([PNPM]);
      const bad = await request(app)
        .post('/knowledge/items/relocate')
        .send({ ids: [rule.id], to: { kind: 'agent', agent: 'nobody' } });
      expect(bad.status).toBe(400);
    });

    it('gives a rule to every agent by writing the files they read, never a Harbor copy (every-agent)', async () => {
      const rule = (await items()).find(
        (i) => i.source.kind !== 'harbor' && i.text === PNPM
      )!;
      const res = await request(app)
        .post('/knowledge/items/relocate')
        .send({ ids: [rule.id], to: { kind: 'every-agent' }, widen: true });
      expect(res.status).toBe(200);
      const body = itemRelocateResponseSchema.parse(res.body);
      expect(body.summary).toMatch(/to every agent: added to /);
      // The line stays where it is written; the app writes the other files.
      expect(body.changes.length).toBeGreaterThan(0);
      expect(
        body.changes.every(
          (c) =>
            (c.type === 'file-edit' && c.after.includes(`- ${PNPM}`)) ||
            (c.type === 'file-create' && c.text.includes(`- ${PNPM}`))
        )
      ).toBe(true);
      expect(
        body.changes.map((c) => c.type === 'file-edit' && c.path)
      ).not.toContain(rule.source.path);
      expect(body.editId).not.toBeNull();
      expect(harbor.rules).toEqual([]);
    });
  });
});
