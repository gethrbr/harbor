import * as fs from 'fs';
import * as path from 'path';

// packages/backend/src/__tests__/architecture -> up 3 to packages/backend.
const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..');
// The core's file only, not `cloud.prisma`: the guarded services are core,
// so their SQL must name core tables.
const SCHEMA_PATH = path.join(BACKEND_ROOT, 'prisma', 'schema.prisma');

const GUARDED = [
  'services/atom-usage.service.ts',
  'services/serve-ledger.service.ts',
];

/** Table names (`@@map`) and every field name, harvested from schema.prisma. */
interface SchemaNames {
  readonly tables: ReadonlySet<string>;
  readonly columns: ReadonlySet<string>;
}

function parseSchema(source: string): SchemaNames {
  const tables = new Set<string>();
  const columns = new Set<string>();

  for (const match of source.matchAll(/@@map\("([^"]+)"\)/g))
    tables.add(match[1]);
  // A model with no `@@map` is addressed by its model name.
  for (const match of source.matchAll(/^model\s+(\w+)\s*\{/gm))
    tables.add(match[1]);
  for (const match of source.matchAll(/^\s{2,}(\w+)\s+\w+/gm))
    columns.add(match[1]);
  for (const match of source.matchAll(/@map\("([^"]+)"\)/g))
    columns.add(match[1]);

  return { tables, columns };
}

function rawIdentifiers(source: string): string[] {
  const found = new Set<string>();
  const templates = source.matchAll(
    /\$(?:queryRaw|executeRaw)(?:<[^>]*>)?`([\s\S]*?)`/g
  );
  for (const template of templates) {
    for (const ident of template[1].matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)) {
      found.add(ident[1]);
    }
  }
  return [...found];
}

const schema = parseSchema(fs.readFileSync(SCHEMA_PATH, 'utf8'));

describe('raw SQL identifiers exist in schema.prisma', () => {
  it.each(GUARDED)('%s', (relativePath) => {
    const source = fs.readFileSync(
      path.join(BACKEND_ROOT, 'src', relativePath),
      'utf8'
    );
    const identifiers = rawIdentifiers(source);

    expect(identifiers.length).toBeGreaterThan(0);

    const unknown = identifiers.filter(
      (name) => !schema.tables.has(name) && !schema.columns.has(name)
    );
    expect(unknown).toEqual([]);
  });

  // The specific pairing the readiness query depends on. Named explicitly because the
  // generic check above would still pass if `occurredAt` survived on some OTHER
  // model after being dropped from this one.
  it('citation_observations still has the columns the readiness query reads', () => {
    const source = fs.readFileSync(SCHEMA_PATH, 'utf8');
    const model = source.match(/model CitationObservation \{([\s\S]*?)\n\}/);
    expect(model).not.toBeNull();

    const body = model![1];
    expect(body).toContain('@@map("citation_observations")');
    expect(body).toMatch(/^\s+workspaceId\s+String/m);
    expect(body).toMatch(/^\s+occurredAt\s+DateTime/m);
  });
});

/**
 * Positive control. An absence-PASS is unfalsifiable: without this, a broken
 * extractor that found zero identifiers would report a clean bill of health
 * forever. These prove the detector fires.
 */
describe('self-test: the detector actually detects', () => {
  it('extracts identifiers from a raw template and ignores SQL functions', () => {
    const sample = `
      const rows = await prisma.$queryRaw<{ days: number }[]>\`
        SELECT COUNT(DISTINCT DATE_TRUNC('day', "occurredAt"))::int AS days
        FROM "citation_observations"
        WHERE "workspaceId" = \${workspaceId}
      \`;
    `;
    expect(rawIdentifiers(sample).sort()).toEqual([
      'citation_observations',
      'occurredAt',
      'workspaceId',
    ]);
  });

  it('flags an identifier the schema does not have', () => {
    const sample =
      'prisma.$queryRaw`SELECT "id" FROM "tables_that_never_were"`';
    const unknown = rawIdentifiers(sample).filter(
      (name) => !schema.tables.has(name) && !schema.columns.has(name)
    );
    expect(unknown).toEqual(['tables_that_never_were']);
  });

  it('does not scan SQL that is not in a raw template', () => {
    const sample = 'const doc = `SELECT * FROM "not_a_real_table"`;';
    expect(rawIdentifiers(sample)).toEqual([]);
  });

  it('parses real tables and columns out of the live schema', () => {
    expect(schema.tables.has('citation_observations')).toBe(true);
    expect(schema.columns.has('occurredAt')).toBe(true);
    expect(schema.tables.has('a_table_nobody_declared')).toBe(false);
  });
});
