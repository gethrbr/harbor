import { deriveAtomDomain, isSourceRepoPath } from '@/lib/kg/atom-domain';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

describe('deriveAtomDomain', () => {
  describe('a joined category outranks everything inferred', () => {
    it.each([
      'CODING',
      'TESTING',
      'ARCHITECTURE',
      'TOOLING',
      'STYLE',
      'WORKFLOW',
    ])('reads %s as engineering', (category) => {
      expect(deriveAtomDomain({ type: 'convention', category })).toBe(
        'engineering'
      );
    });

    it('reads OTHER as UNSET, not as a decision: it is what every writer emits when nobody chose', () => {
      expect(
        deriveAtomDomain({ type: STORED_FACT_ATOM_TYPE, category: 'OTHER' })
      ).toBe('unknown');
    });

    it('lets a STATED domain win over any category on the same atom', () => {
      // The precedence that replaces "category wins": a recorded classification
      // outranks an inferred one, in both directions.
      expect(
        deriveAtomDomain({
          type: 'convention',
          domain: 'NON_ENGINEERING',
          category: 'CODING',
        })
      ).toBe('non-engineering');
      expect(
        deriveAtomDomain({
          type: 'convention',
          domain: 'ENGINEERING',
          category: 'OTHER',
        })
      ).toBe('engineering');
    });

    it('treats a NULL domain as unclassified, never as non-engineering', () => {
      expect(
        deriveAtomDomain({
          type: 'convention',
          domain: null,
          category: 'OTHER',
        })
      ).toBe('unknown');
      expect(
        deriveAtomDomain({ type: STORED_FACT_ATOM_TYPE, domain: undefined })
      ).toBe('unknown');
    });

    it('an unset category no longer beats a source path on the same atom', () => {
      // Was: OTHER won and returned non-engineering. Now OTHER carries no
      // information, so the atom's own stored `filePath` decides.
      expect(
        deriveAtomDomain({
          type: 'convention',
          category: 'OTHER',
          filePath: 'packages/backend/src/index.ts',
        })
      ).toBe('engineering');
    });
  });

  it('reads a run outcome as engineering: there is no other writer of them', () => {
    expect(deriveAtomDomain({ type: 'run-outcome' })).toBe('engineering');
  });

  it('reads a memory chunk of a source file as engineering', () => {
    expect(
      deriveAtomDomain({
        type: 'memory-chunk',
        filePath: 'packages/backend/src/services/knowledge-graph.service.ts',
      })
    ).toBe('engineering');
  });

  it('leaves an underivable atom UNKNOWN rather than folding it into a real bucket', () => {
    expect(
      deriveAtomDomain({ type: 'memory-chunk', filePath: 'Q3 Planning.docx' })
    ).toBe('unknown');
    expect(deriveAtomDomain({ type: 'skill' })).toBe('unknown');
    expect(deriveAtomDomain({ type: 'doc' })).toBe('unknown');
    expect(deriveAtomDomain({ type: 'memory-chunk' })).toBe('unknown');
  });

  it('does not read an empty category as OTHER', () => {
    // `category: null` means "not joined", not "categorised as other". Coercing
    // one into the other would report every un-joined atom as non-engineering
    // and make the gap the split looks for appear out of nowhere.
    expect(deriveAtomDomain({ type: 'skill', category: null })).toBe('unknown');
    expect(deriveAtomDomain({ type: 'skill', category: '' })).toBe('unknown');
  });
});

describe('isSourceRepoPath', () => {
  it('accepts source extensions and the agent-context files by exact basename', () => {
    expect(isSourceRepoPath('src/app.tsx')).toBe(true);
    expect(isSourceRepoPath('prisma/schema.prisma')).toBe(true);
    expect(isSourceRepoPath('infra/main.tf')).toBe(true);
    expect(isSourceRepoPath('Dockerfile')).toBe(true);
    expect(isSourceRepoPath('Makefile')).toBe(true);
    expect(isSourceRepoPath('CLAUDE.md')).toBe(true);
    expect(isSourceRepoPath('some/nested/AGENTS.md')).toBe(true);
  });

  // The distinction the extension alone cannot make, which is why only exact
  // agent-context basenames are admitted.
  it('does not accept prose that merely shares an extension with an agent file', () => {
    expect(isSourceRepoPath('notes/rates.md')).toBe(false);
    expect(isSourceRepoPath('README.md')).toBe(false);
    expect(isSourceRepoPath('notes.txt')).toBe(false);
    expect(isSourceRepoPath('')).toBe(false);
  });

  it('is case-insensitive on both the basename and the extension', () => {
    expect(isSourceRepoPath('src/App.TSX')).toBe(true);
    expect(isSourceRepoPath('claude.md')).toBe(true);
  });
});
