import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const VALIDATION_PATH = join(
  HERE,
  '../../../../backend/src/lib/validations/mcp-setup.validation.ts'
);

export function backendProviderEnum(): string[] {
  const source = readFileSync(VALIDATION_PATH, 'utf8');
  const block = /const providerEnum = z\.enum\(\[([\s\S]*?)\]\)/.exec(source);
  if (!block) return [];
  return [...block[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}
