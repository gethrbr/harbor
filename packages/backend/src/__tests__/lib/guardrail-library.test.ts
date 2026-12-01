import {
  GUARDRAIL_CATALOG,
  isOffered,
  LIBRARY_SHELVES,
  libraryEntries,
} from '@/lib/guardrails/catalog';
import { STORED_GH_MERGE_BYPASS_ID } from '@/lib/kg/stored-values';

describe('the guardrail library', () => {
  const entries = libraryEntries();

  it('offers every ready-made guardrail but Prisma’s, once each', () => {
    expect(entries).toHaveLength(GUARDRAIL_CATALOG.filter(isOffered).length);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('never offers a Prisma command, though the CLI still ships them', () => {
    expect(entries.some((e) => e.command.startsWith('prisma'))).toBe(false);
    expect(entries.some((e) => e.id === 'edit-applied-migration')).toBe(false);
    expect(
      GUARDRAIL_CATALOG.some((e) => e.matcher.id === 'prisma-db-push')
    ).toBe(true);
  });

  it('puts each command on the shelf of the tool it belongs to', () => {
    const shelf = (id: string) => entries.find((e) => e.id === id)?.shelf;
    expect(shelf('git-push-force')).toBe('git');
    expect(shelf('xargs-git-checkout-paths')).toBe('git');
    expect(shelf(STORED_GH_MERGE_BYPASS_ID)).toBe('github');
    expect(shelf('edit-ci-workflow')).toBe('github');
    expect(shelf('pg-restore-into-database')).toBe('databases');
    expect(shelf('docker-volume-rm')).toBe('docker');
    expect(shelf('npm-publish')).toBe('cloud');
    expect(shelf('rm-recursive')).toBe('files');
    expect(shelf('write-dotenv')).toBe('files');
    // An MCP tool sits on its own shelf, whichever server it belongs to.
    expect(shelf('mcp-github-merge-pull-request')).toBe('mcp');
    expect(shelf('mcp-sql-write')).toBe('mcp');
  });

  it('leaves no shelf empty', () => {
    for (const name of LIBRARY_SHELVES) {
      expect(entries.some((e) => e.shelf === name)).toBe(true);
    }
  });
});
