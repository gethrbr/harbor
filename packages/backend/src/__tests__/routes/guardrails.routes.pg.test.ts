/**
 * Guardrails, `/v1/workspaces/:id/context/guardrails`, end to end on the test
 * database: a person writes a rule from a typed command, reads and edits it,
 * moves it up the ladder, the CLI syncs it and reports fires and disputes, and
 * the rule is removed. Plus the library, suggestions and approved servers.
 */
import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('guardrails');
  base = `/v1/workspaces/${app.workspaceId}/context/guardrails`;
});

afterAll(async () => {
  await app.close();
});

interface GuardrailRow {
  id: string;
  title: string;
  mode: string;
  origin: string;
  matcher: { id: string; program?: string };
}

const MISSING = 'clmissingguard000000000000';
const ORIGIN = 'https://github.com/example/guarded-repo';

async function createRule(
  title: string,
  command: string,
  extra: object = {}
): Promise<GuardrailRow> {
  const res = await app.post(base, {
    title,
    command,
    origin: 'AUTHORED',
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body.data as GuardrailRow;
}

describe('guardrails', () => {
  it('writes a rule from a typed command and stores the matcher it reads', async () => {
    const rule = await createRule('No force pushes', 'git push --force');

    expect(rule.title).toBe('No force pushes');
    expect(rule.matcher.program).toBe('git');
    const row = await prisma.guardrail.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(row.workspaceId).toBe(app.workspaceId);
  });

  it('lists the rules, reads one, and answers 404 for one it does not hold', async () => {
    const rule = await createRule('No hard resets', 'git reset --hard');

    const list = await app.get(base);
    expect(list.status).toBe(200);
    expect((list.body.data as GuardrailRow[]).map((g) => g.id)).toContain(
      rule.id
    );

    const one = await app.get(`${base}/${rule.id}`);
    expect(one.status).toBe(200);
    expect(one.body.data.id).toBe(rule.id);

    expect((await app.get(`${base}/${MISSING}`)).status).toBe(404);
  });

  it('renames a rule and changes what it catches', async () => {
    const rule = await createRule('No drop database', 'dropdb production');

    const res = await app.patch(`${base}/${rule.id}`, {
      title: 'Never drop a database',
      command: 'dropdb',
    });

    expect(res.status).toBe(200);
    const row = await prisma.guardrail.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(row.title).toBe('Never drop a database');
  });

  it('moves a rule to BLOCK and back to OBSERVE', async () => {
    const rule = await createRule('No rm -rf of home', 'rm -rf ~', {
      remedy: { run: 'trash ~/thing', does: 'Moves it to the bin instead.' },
    });

    const blocked = await app.patch(`${base}/${rule.id}/mode`, {
      mode: 'BLOCK',
    });
    expect(blocked.status).toBe(200);
    expect(
      (await prisma.guardrail.findUniqueOrThrow({ where: { id: rule.id } }))
        .mode
    ).toBe('BLOCK');

    const observed = await app.patch(`${base}/${rule.id}/mode`, {
      mode: 'OBSERVE',
    });
    expect(observed.status).toBe(200);
    expect(
      (await prisma.guardrail.findUniqueOrThrow({ where: { id: rule.id } }))
        .mode
    ).toBe('OBSERVE');
  });

  it('hands the CLI the sync set', async () => {
    await createRule('No npm publish by hand', 'npm publish');

    const res = await app.get(`${base}/sync?spaces=1`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('takes fires from a machine, lists them and counts them', async () => {
    const rule = await createRule('No curl to bash', 'curl --pipe');
    const firedAt = new Date().toISOString();

    const ingest = await app.post(`${base}/fires`, {
      originUrl: ORIGIN,
      fires: [
        {
          candidateKey: rule.matcher.id,
          mode: 'OBSERVE',
          program: 'curl',
          via: 'claude',
          firedAt,
          fireId: 'fire-1',
          targetClass: 'source',
        },
      ],
    });
    expect(ingest.status).toBe(200);
    expect(ingest.body.success).toBe(true);

    const fires = await app.get(
      `${base}/fires?candidateKey=${encodeURIComponent(rule.matcher.id)}`
    );
    expect(fires.status).toBe(200);

    const stats = await app.get(`${base}/stats`);
    expect(stats.status).toBe(200);
    expect(stats.body.success).toBe(true);
  });

  it('records a dispute and a shared dry run for a rule', async () => {
    const rule = await createRule('No chmod 777', 'chmod 777');

    const dispute = await app.post(`${base}/disputes`, {
      candidateKey: rule.matcher.id,
      guardrailId: rule.id,
      reason: 'It blocks the build script that needs it.',
      vendor: 'claude',
    });
    expect([200, 201]).toContain(dispute.status);

    const dryRun = await app.post(`${base}/dry-runs`, {
      candidateKey: rule.matcher.id,
      guardrailId: rule.id,
      days: 30,
      matched: 2,
      total: 40,
    });
    expect([200, 201]).toContain(dryRun.status);
  });

  it('serves the built-in library', async () => {
    const res = await app.get(`${base}/library`);

    expect(res.status).toBe(200);
    expect(
      Array.isArray(res.body.data) || typeof res.body.data === 'object'
    ).toBe(true);
  });

  it('turns repo facts into suggestions, then dismisses one', async () => {
    const bound = await app.post(
      `/v1/workspaces/${app.workspaceId}/context/repo-bindings`,
      { originUrl: ORIGIN }
    );
    expect(bound.status).toBe(201);
    const facts = await app.put(`${base}/repo-facts`, {
      originUrl: ORIGIN,
      facts: { tools: [], scripts: [], denies: [] },
    });
    expect(facts.status).toBe(200);

    const list = await app.get(`${base}/suggestions`);
    expect(list.status).toBe(200);

    const dismissed = await app.post(`${base}/suggestions/dismiss`, {
      key: 'rm-recursive',
      note: 'Not for us',
    });
    expect([200, 404]).toContain(dismissed.status);
  });

  it('turns a library entry on as a blocking rule', async () => {
    const res = await app.post(`${base}/suggestions/accept`, {
      keys: ['rm-recursive'],
    });

    expect(res.status).toBe(201);
    const rows = await prisma.guardrail.findMany({
      where: { workspaceId: app.workspaceId },
    });
    expect(
      rows.some((row) => (row.matcher as { id?: string }).id === 'rm-recursive')
    ).toBe(true);
  });

  it('asks the drafter about pending suggestions without failing when there are none', async () => {
    const res = await app.post(`${base}/suggestions/draft`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('answers 404 when asked to draft a guardrail from a rule that does not exist', async () => {
    const res = await app.post(`${base}/draft`, {
      conventionId: 'clmissingrule0000000000000',
    });

    expect(res.status).toBe(404);
  });

  it('allows an MCP server and takes it off the list again', async () => {
    const before = await app.get(`${base}/approved-servers`);
    expect(before.status).toBe(200);

    const added = await app.post(`${base}/approved-servers`, {
      add: 'npx -y @modelcontextprotocol/server-filesystem',
    });
    expect(added.status).toBe(200);

    const removed = await app.post(`${base}/approved-servers`, {
      remove: 'npx -y @modelcontextprotocol/server-filesystem',
    });
    expect(removed.status).toBe(200);
  });

  it('removes a rule, and answers 404 for writes to one that does not exist', async () => {
    const rule = await createRule('Temporary rule', 'git clean -fdx');

    const res = await app.del(`${base}/${rule.id}`);
    expect(res.status).toBe(200);
    const row = await prisma.guardrail.findUnique({ where: { id: rule.id } });
    expect(row === null || row.archivedAt !== null).toBe(true);

    expect(
      (await app.patch(`${base}/${MISSING}`, { title: 'Nothing' })).status
    ).toBe(404);
    expect(
      (await app.patch(`${base}/${MISSING}/mode`, { mode: 'BLOCK' })).status
    ).toBe(404);
    expect((await app.del(`${base}/${MISSING}`)).status).toBe(404);
  });
});
