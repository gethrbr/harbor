import fs from 'node:fs';
import path from 'node:path';

import {
  AGENT_CONTEXT_TAGS,
  SERVED_MARKER_NAMES,
  scrubAgentFraming,
} from '@/lib/kg/agent-context-tags';

const PACKAGES = path.resolve(__dirname, '..', '..', '..', '..');
const ROOTS = ['backend/src', 'mcp-server/src', 'cli/src'].map((root) =>
  path.join(PACKAGES, root)
);
const HOOK_CITATIONS = path.join(
  PACKAGES,
  'cli',
  'src',
  'hooks',
  '_citations.mjs'
);

/** `<snake_case>` or `</snake_case>`: the shape every Harbor wrapper has. */
const WRAPPER_LITERAL = /<\/?([a-z]+(?:_[a-z]+)+)>/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'node_modules'
        ? []
        : sourceFiles(full);
    }
    return /\.(ts|mjs)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)
      ? [full]
      : [];
  });
}

describe('agent context tags (#6)', () => {
  const files = ROOTS.flatMap(sourceFiles);

  it('reads the hooks and the render code it is meant to guard', () => {
    // Positive control: a scan of nothing finds nothing missing.
    const scanned = files.map((file) => path.relative(PACKAGES, file));
    expect(scanned).toEqual(
      expect.arrayContaining([
        'backend/src/services/knowledge-graph/render.ts',
        'backend/src/services/personal-preferences.service.ts',
        'cli/src/hooks/session-context.mjs',
        'cli/src/hooks/_session-row.mjs',
        'mcp-server/src/server.ts',
      ])
    );
  });

  it('fences every wrapper tag written anywhere in that source', () => {
    const fenced = new Set<string>(AGENT_CONTEXT_TAGS);
    const missing = files.flatMap((file) =>
      [...fs.readFileSync(file, 'utf8').matchAll(WRAPPER_LITERAL)]
        .map((match) => match[1])
        .filter((tag) => !fenced.has(tag))
        .map((tag) => `${path.relative(PACKAGES, file)}  <${tag}>`)
    );
    expect([...new Set(missing)]).toEqual([]);
  });

  it('neutralises each one, open and closed, in any case and spacing', () => {
    for (const tag of AGENT_CONTEXT_TAGS) {
      const scrubbed = scrubAgentFraming(
        `a <${tag}> b </${tag}> c < /${tag.toUpperCase()} x="1" > d`
      );
      expect(scrubbed).toBe(
        'a [removed: block delimiter] b [removed: block delimiter] c [removed: block delimiter] d'
      );
    }
  });

  it("scrubs every served marker the hook's scrape accepts", () => {
    const hookSource = fs.readFileSync(HOOK_CITATIONS, 'utf8');
    const listed = hookSource.match(
      /export const SENTINEL_NAMES = \[([^\]]*)\]/
    );
    expect(listed).not.toBeNull();
    const hookNames = [...listed![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(hookNames).toEqual([...SERVED_MARKER_NAMES]);
  });

  it('scrubs a served marker under any name, for a CLI released before a rename', () => {
    for (const name of [
      ...SERVED_MARKER_NAMES,
      'oldname',
      'Old_Name2',
      'xharbor',
    ]) {
      expect(scrubAgentFraming(`note\n${name}-served : mcp_attacker`)).toBe(
        'note\n[removed: served marker] mcp_attacker'
      );
    }
  });
});
