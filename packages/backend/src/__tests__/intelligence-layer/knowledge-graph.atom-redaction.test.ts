/**
 * Goldens for `KnowledgeGraphService.redactAtomSecrets`.
 *
 * The KG is a long-lived re-injection surface: an atom's free-text is written
 * to three durable stores (Postgres `kgAtom.body`, the per-atom object-store `.md` file,
 * and the object store `manifest.json`) and re-injected verbatim into every future agent
 * prompt that retrieves it. A credential that leaks into atom text therefore
 * leaks into prompts forever. These tests pin that every free-text field is
 * scrubbed before persistence while every structural field (ids, tags, enums,
 * edges, timestamps) is preserved byte-for-byte, plus the wiring through the
 * public `serializeAtomFile` exit.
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

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import {
  KG_SCHEMA_VERSION,
  type ConventionManifestEntry,
  type ManifestEntry,
} from '@/lib/types/knowledge-graph';
import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  defaultTokenize,
  KnowledgeGraphService,
  sanitizeQueryHint,
} from '@/services/knowledge-graph.service';

/** A credential string known to match the secret-pattern catalog. */
const SECRET = 'sk-ant-api03-abcDEF1234567890zzzzzzzz';
const REDACTED = '[REDACTED]';

const CREATED = '2026-01-01T00:00:00.000Z';
const ACCESSED = '2026-02-02T00:00:00.000Z';

/** Typed accessor for the private helper under test (no `any`). */
interface RedactAccessor {
  redactAtomSecrets<T extends ManifestEntry>(atom: T): T;
}
function redact<T extends ManifestEntry>(
  svc: KnowledgeGraphService,
  atom: T
): T {
  return (svc as unknown as RedactAccessor).redactAtomSecrets(atom);
}

function makeService(): KnowledgeGraphService {
  return new KnowledgeGraphService({} as never);
}

function runOutcomeAtom(): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'run-outcome',
    id: 'ka_work_1',
    workspaceId: 'ws_1',
    spaceId: 'proj_1',
    agentRunId: 'run_1',
    outcome: 'success' as const,
    tags: ['auth', 'token'],
    body: `Fixed login. Used key ${SECRET} during repro.`,
    confidence: 0.8,
    reverted: false,
    edges: [
      {
        type: 'resolved',
        targetId: 'ka_issue_1',
        weight: 1,
        createdAt: CREATED,
      },
    ],
    created: CREATED,
    lastAccessedAt: ACCESSED,
    storeKey: 'kg/ws_1/atoms/ka_work_1.md',
    provenance: {
      origin: 'connector',
      connectorId: 'slack',
      sourceUrl: 'https://slack.example/x',
      sourceQuote: `pasted ${SECRET} in #ops`,
      capturedAt: CREATED,
    },
  };
}

function conventionAtom(): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    conventionId: 'conv_1',
    id: 'ka_conv_1',
    workspaceId: 'ws_1',
    tags: ['style'],
    body: `Always rotate ${SECRET} quarterly.`,
    confidence: 0.9,
    reverted: false,
    edges: [],
    created: CREATED,
    lastAccessedAt: ACCESSED,
    storeKey: 'kg/ws_1/ws-atoms/ka_conv_1.md',
    provenance: {
      origin: 'connector',
      connectorId: 'gmail',
      sourceQuote: `mail body had ${SECRET}`,
    },
  };
}

describe('KnowledgeGraphService.redactAtomSecrets', () => {
  const svc = makeService();

  it('redacts every free-text field of an atom, preserving structure', () => {
    const out = redact(svc, runOutcomeAtom());

    // Free-text → scrubbed
    expect(out.body).not.toContain(SECRET);
    expect(out.body).toContain(REDACTED);
    expect(out.provenance?.sourceQuote).toBe(`pasted ${REDACTED} in #ops`);

    // Structure → untouched
    expect(out.id).toBe('ka_work_1');
    expect(out.type === 'run-outcome' && out.agentRunId).toBe('run_1');
    expect(out.tags).toEqual(['auth', 'token']);
    expect(out.edges).toEqual([
      {
        type: 'resolved',
        targetId: 'ka_issue_1',
        weight: 1,
        createdAt: CREATED,
      },
    ]);
    expect(out.created).toBe(CREATED);
    expect(out.lastAccessedAt).toBe(ACCESSED);
    expect(out.storeKey).toBe('kg/ws_1/atoms/ka_work_1.md');
    expect(out.provenance?.sourceUrl).toBe('https://slack.example/x');
  });

  it('redacts a workspace (convention) atom body + provenance', () => {
    const out = redact(svc, conventionAtom());
    expect(out.body).not.toContain(SECRET);
    expect(out.body).toContain(REDACTED);
    expect(out.provenance?.sourceQuote).toBe(`mail body had ${REDACTED}`);
    expect(out.conventionId).toBe('conv_1');
  });

  it('does not mutate the input atom (returns a shallow clone)', () => {
    const input = runOutcomeAtom();
    const out = redact(svc, input);
    expect(input.body).toContain(SECRET); // original untouched
    expect(out).not.toBe(input);
  });

  it('is idempotent: re-redacting an already-clean atom is a no-op', () => {
    const once = redact(svc, runOutcomeAtom());
    const twice = redact(svc, once);
    expect(twice).toEqual(once);
  });

  it('leaves a secret-free atom byte-identical in its text fields', () => {
    const clean = runOutcomeAtom();
    clean.body = 'Fixed the login redirect bug.';
    clean.provenance = undefined;
    const out = redact(svc, clean);
    expect(out.body).toBe('Fixed the login redirect bug.');
  });

  it('scrubs the secret through the public serializeAtomFile exit', () => {
    const file = svc.serializeAtomFile(runOutcomeAtom());
    expect(file).not.toContain(SECRET);
    expect(file).toContain(REDACTED);
    // frontmatter ids still present (proves only free-text was touched)
    expect(file).toContain('"agentRunId": "run_1"');
  });
});

/**
 * #10. The search tokens built
 * from a prompt are kept in the retrieval log for 7 to 180 days, and a key in
 * the prompt was kept with them, split into pieces. Every token site goes
 * through `sanitizeQueryHint`, so that is where a secret is dropped.
 */
describe('search tokens hold no secret', () => {
  const PROMPT = `why does ${SECRET} fail on the deploy pipeline`;
  const fragments = (tokens: readonly string[]): string[] =>
    tokens.filter((t) => /api03|abcdef|zzzz|sk-ant/i.test(t));

  it('sanitizeQueryHint drops the key and keeps the question', () => {
    const hint = sanitizeQueryHint(PROMPT);
    expect(hint).not.toContain('api03');
    expect(fragments(defaultTokenize(hint))).toEqual([]);
    expect(defaultTokenize(hint)).toEqual(
      expect.arrayContaining(['deploy', 'pipeline'])
    );
    // Not even the marker: it would match every atom that once held a key.
    expect(hint).not.toContain('REDACTED');
  });

  it('a hint that is only a key has nothing left to recall on', () => {
    expect(sanitizeQueryHint(SECRET)).toBe('');
  });

  it('the tokens a recall reports for its log hold no fragment', async () => {
    const s3 = { getObjectWithEtag: async () => null };
    const result = await new KnowledgeGraphService(
      s3 as never
    ).buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: 'ws_tokens',
      spaceId: null,
      queryHint: PROMPT,
      charBudget: 2000,
    });
    expect(result.queryTokens?.length).toBeGreaterThan(0);
    expect(fragments(result.queryTokens ?? [])).toEqual([]);
  });
});
