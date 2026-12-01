import * as fs from 'fs';
import * as path from 'path';

const ROUTE_DIR = path.join(__dirname, '..', '..', 'routes');
// These routes are checked where they ship; the local edition does not have them.
const CLOUD_ROUTES = ['env-bundle.routes.ts', 'mcp-proxy-search.routes.ts']
  .map((file) => path.join(ROUTE_DIR, file))
  .filter((file) => fs.existsSync(file));
/** Exempt handlers that only CLOUD_ROUTES mount, so they are absent from the local edition. */
const ABSENT_CLOUD_HANDLERS =
  CLOUD_ROUTES.length > 0
    ? []
    : ['getEnvBundle', 'postAgentRecord', 'postAgentHold', 'getAgentHold'];
const ROUTES = [
  ...[
    'mcp-proxy.routes.ts',
    'context-session.routes.ts',
    'repo-binding.routes.ts',
  ].map((file) => path.join(ROUTE_DIR, file)),
  ...CLOUD_ROUTES,
];
const SRC_DIR = path.join(__dirname, '..', '..');

/**
 * Every controller file these routers pull a handler from (`controllers/`, or
 * `cloud/` for the hosted edition's own), and which names.
 */
function mountedHandlers(): Map<string, string[]> {
  const source = ROUTES.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const byFile = new Map<string, string[]>();
  const importRe =
    /import\s*\{([^}]+)\}\s*from\s*'(?:\.\.|@)\/((?:controllers|cloud)\/[\w.-]+)'/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(source)) !== null) {
    const names = m[1]
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean);
    const file = `${m[2]}.ts`;
    byFile.set(file, [...(byFile.get(file) ?? []), ...names]);
  }
  return byFile;
}

/**
 * Handlers that return nothing a model could read as content.
 *
 * Each entry states WHAT the handler returns, so the next person can check the
 * claim instead of trusting the list. A handler that starts returning atom
 * text belongs above this line, not in it.
 */
const NO_MODEL_BOUND_CONTENT: Record<string, string> = {
  postContextCitation: 'write path: records a citation, returns ok',
  postActionFit:
    'returns rule ids and nothing else: the rule text it judges goes to its own model call through `workspacePii`, and the CLI already holds that text, masked, from GET /action-rules',

  revokeOwnMcpToken: 'returns `{ revoked: boolean }`, no content',
  postAgentRecord:
    'returns `{ status, id }` for the learning the caller just supplied, ' +
    'no content',
  revokeLearningProxy: 'returns `{ ok, id }`, no chunk content',
  postAgentHold: 'returns `{ id }` for the hold the caller just filed',
  getAgentHold: 'returns the hold id, `allow`/`deny`/null and a time, no text',
  postAgentGuardrailFires:
    "write path: files the caller's own guardrail fires, returns `{ received, stored }`",

  // ── context-session.controller.ts, the CLI hook router ──────────────────
  postSessionReport:
    'write path: reinforces the served set and returns counts ' +
    '(`reinforced`, `cited`, `bridged`), no atom text',
  getLoopMetrics:
    'returns loop-metric counts and ids for `harbor doctor`, no atom text',
  postCorrection:
    'write path: queues the correction the caller just sent and returns ' +
    '`{ success, queued }`, no content; the text reaches the model through ' +
    'the service, under the workspace people mask',

  // ── handoff.controller.ts, the same router ──────────────────────────────
  postHandoff:
    'write path: returns the id, goal, branch, vendor and times of the note ' +
    'the caller just POSTed (an echo of this request, secrets stripped); the ' +
    'note body is not returned. List and pick mask through the people mask.',

  getEnvBundle:
    'returns two empty lists and a constant hash, so installed CLIs reclaim ' +
    'the files they wrote; no text',

  // ── repo-binding.controller.ts: everything but `getContextBundle` ────────
  //
  // Bindings are configuration: an origin URL, sync flags, the bound Space's
  // id and name. None of these returns a person, an atom or a synced file.
  listRepoBindings:
    'returns the bindings with their Space id and name and `listedBySource`; ' +
    'no person and no synced text',
  createRepoBinding: 'write path, returns the binding it created',
  createRepoBindingsBulk:
    'write path, returns a per-origin result and two counts',
  updateRepoBinding: 'write path, returns the updated binding',
  deleteRepoBinding: 'returns `{}`',
  toggleRepoBindingSync: 'returns the binding with its new sync flag',
  resolveRepoBinding: 'returns the binding for an origin URL, or null',
  importRepoRules:
    "write path: files the caller's own rules files as proposals and " +
    'returns a path, a status and counts per file',
};

function handlerBodies(): Map<string, string> {
  const bodies = new Map<string, string>();

  for (const [file, mounted] of mountedHandlers()) {
    const full = path.join(SRC_DIR, file);
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8');
    const pattern = /^export const (\w+) = (?:async \(|asyncHandler\()/gm;
    const starts: Array<{ name: string; index: number }> = [];

    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      starts.push({ name: match[1], index: match.index });
    }

    starts.forEach((start, i) => {
      // Only the handlers this router actually mounts. `staging.controller.ts`
      // serves the web app too, and those doors are not this boundary.
      if (!mounted.includes(start.name)) return;
      const end = i + 1 < starts.length ? starts[i + 1].index : source.length;
      bodies.set(start.name, source.slice(start.index, end));
    });
  }
  return bodies;
}

describe('the MCP proxy: every door masks or says why not', () => {
  it('finds the handlers at all, so a rename cannot empty this suite', () => {
    // Without this the regex could stop matching, every loop below would run
    // zero times, and the file would report a clean sheet for a boundary it
    // never looked at.
    const names = [...handlerBodies().keys()];
    expect(names.length).toBeGreaterThanOrEqual(9);
    if (CLOUD_ROUTES.length > 0)
      expect(names).toContain('searchKnowledgeProxy');
    expect(names).toContain('getKnowledgeProxy');
    expect(names).toContain('postSessionBundle');
    expect(names).toContain('getContextBundle');
    if (CLOUD_ROUTES.length > 0) expect(names).toContain('getEnvBundle');
  });

  it('masks in every handler that returns model-bound content', () => {
    const offenders: string[] = [];
    for (const [name, body] of handlerBodies()) {
      if (name in NO_MODEL_BOUND_CONTENT) continue;
      if (!body.includes('modelTransportMasker(')) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the exemption list honest: every entry still exists', () => {
    const names = new Set(handlerBodies().keys());
    const stale = Object.keys(NO_MODEL_BOUND_CONTENT).filter(
      (name) => !names.has(name) && !ABSENT_CLOUD_HANDLERS.includes(name)
    );
    expect(stale).toEqual([]);
  });

  it('no exempt handler quietly started returning atom text', () => {
    // A cheap proxy for "did this become a content route": the exempt handlers
    // are write paths and status endpoints, so none of them should be reading
    // the knowledge graph.
    const reading: string[] = [];
    for (const [name, body] of handlerBodies()) {
      if (!(name in NO_MODEL_BOUND_CONTENT)) continue;
      if (/searchWorkspace\(|searchSpace\(/.test(body)) {
        reading.push(name);
      }
    }
    expect(reading).toEqual([]);
  });

  it('the masker fails closed rather than degrading to a no-op', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', '..', 'lib', 'kg', 'model-transport-mask.ts'),
      'utf8'
    );
    expect(source).not.toMatch(/catch\s*(\(|\{)/);
  });

  it('reads the people through the real masking class, not the package mock', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', '..', 'lib', 'kg', 'model-transport-mask.ts'),
      'utf8'
    );
    // Importing `PIIMaskingContext` from the package ROOT resolves to the
    // hand-written backend mock, whose `maskText` is `jest.fn((text) => text)`.
    // Every masking assertion in the transport proof would then pass against a
    // masker that does nothing.
    expect(source).toContain("from '@harbor/ai/pii-masking'");
    expect(source).not.toMatch(/from '@harbor\/ai'/);
  });
});
