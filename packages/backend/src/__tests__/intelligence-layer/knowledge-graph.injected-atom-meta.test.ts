import type { ManifestEntry } from '../../lib/types/knowledge-graph';
import { buildInjectedAtomMeta } from '../../services/knowledge-graph.service';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

function entry(fields: Record<string, unknown>): ManifestEntry {
  return fields as unknown as ManifestEntry;
}

describe('buildInjectedAtomMeta', () => {
  it('maps a convention to its kind, defaulting to CONVENTION', () => {
    const [pref, plain] = buildInjectedAtomMeta([
      entry({ type: 'convention', kind: 'PREFERENCE', body: 'Prefer const' }),
      entry({ type: 'convention', body: 'No default exports' }),
    ]);
    expect(pref).toMatchObject({ title: 'Prefer const', kind: 'PREFERENCE' });
    expect(plain).toMatchObject({
      title: 'No default exports',
      kind: 'CONVENTION',
    });
  });

  it('forwards the atom id, full body, and confidence for the readable view', () => {
    // Body is forwarded verbatim (newlines preserved) so a chat client can
    // render the actual rule; the title is the flattened/truncated gist.
    const body = 'Prefer const.\nNever use var in this repo.';
    const [meta] = buildInjectedAtomMeta([
      entry({
        type: 'convention',
        kind: 'GOTCHA',
        id: 'atom_42',
        body,
        confidence: 0.82,
      }),
    ]);
    expect(meta).toEqual({
      title: 'Prefer const. Never use var in this repo.',
      kind: 'GOTCHA',
      id: 'atom_42',
      body,
      confidence: 0.82,
    });
  });

  it('maps every other atom type onto the receipt vocabulary', () => {
    // Map each type singly so the display cap (6) never hides a case.
    const kindOf = (
      type: string,
      extra: Record<string, unknown> = {}
    ): string =>
      buildInjectedAtomMeta([entry({ type, body: 'x', ...extra })])[0]!.kind;
    expect(kindOf(STORED_FACT_ATOM_TYPE)).toBe('FACT');
    expect(kindOf('memory-chunk')).toBe('FACT');
    expect(kindOf('run-outcome')).toBe('RUN_OUTCOME');
    // Retired types, asserted as INERT for the same reason `doc` is below: a
    // stale atom of a retired type read off an old manifest must degrade to
    // OTHER, not crash the receipt an agent's citation is rendered from.
    expect(kindOf('task')).toBe('OTHER');
    expect(kindOf('user-activity')).toBe('OTHER');
    expect(kindOf('skill')).toBe('OTHER');
    // Docs were deleted: `'doc'` was its own receipt kind (`DOC`) and rendered
    // its title from `name` rather than `body`. Both arms are gone. Asserted as
    // INERT rather than dropped: a stale `doc` atom read off an old manifest
    // must degrade to OTHER with a body-derived title, not crash the receipt.
    expect(kindOf('doc', { name: 'Design System' })).toBe('OTHER');
    const [staleDoc] = buildInjectedAtomMeta([
      entry({ type: 'doc', name: 'Design System', body: 'the body' }),
    ]);
    expect(staleDoc!.title).toBe('the body');
  });

  it('flattens whitespace and truncates titles over 80 chars', () => {
    const long = 'a'.repeat(200);
    const [meta] = buildInjectedAtomMeta([
      entry({ type: 'convention', body: `multi\n  line\t body` }),
    ]);
    expect(meta!.title).toBe('multi line body');

    const [truncated] = buildInjectedAtomMeta([
      entry({ type: STORED_FACT_ATOM_TYPE, body: long }),
    ]);
    expect(truncated!.title).toHaveLength(80); // 79 chars + ellipsis
    expect(truncated!.title.endsWith('…')).toBe(true);
  });

  it('caps the list at 24 atoms (payload backstop)', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      entry({ type: 'convention', body: `rule ${i}` })
    );
    expect(buildInjectedAtomMeta(many)).toHaveLength(24);
  });

  it('returns [] for no atoms', () => {
    expect(buildInjectedAtomMeta([])).toEqual([]);
  });
});
