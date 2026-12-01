import * as fs from 'fs';
import * as path from 'path';

// Repo root: packages/backend/src/__tests__/architecture -> up 5.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');

const SCAN_ROOTS = [
  path.join(REPO_ROOT, 'packages', 'backend', 'src'),
  path.join(REPO_ROOT, 'packages', 'ai', 'src'),
];

const LLM_CALL_FNS = [
  'generateText',
  'streamText',
  'generateObject',
  'streamObject',
  'embed',
  'embedMany',
];

/**
 * Files permitted to import the AI SDK directly. Repo-root-relative POSIX paths.
 * Shrinks as each leak site moves onto the chokepoint.
 */
const ALLOWLIST = new Set<string>([
  // The chokepoint itself + the provider registry it delegates model creation to.
  'packages/ai/src/lib/llm.ts',
  'packages/ai/src/lib/provider-registry.ts',
  'packages/ai/src/cloud/services/ai-agent.service.ts',
  'packages/ai/src/lib/embeddings.ts',
]);

interface Leak {
  line: number;
  rule: string;
  text: string;
}

/** Blank out comments while preserving newlines + length (so line numbers map). */
function blankComments(src: string): string {
  let out = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(
    /(^|[^:])\/\/[^\n]*/g,
    (m, p1: string) => p1 + ' '.repeat(m.length - p1.length)
  );
  return out;
}

function lineOf(content: string, index: number): number {
  return content.slice(0, index).split('\n').length;
}

function isProviderSdk(spec: string): boolean {
  return spec.startsWith('@ai-sdk/') || spec === '@anthropic-ai/sdk';
}

/** Detect AI-SDK leaks in a TS source string. Exported shape for self-tests. */
export function findLeaks(source: string): Leak[] {
  const content = blankComments(source);
  const leaks: Leak[] = [];

  // Static imports: capture the (possibly multi-line) clause + module specifier.
  const staticImport = /import\s+([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = staticImport.exec(content)) !== null) {
    const clause = m[1].trim();
    const spec = m[2];
    const isTypeOnly = clause === 'type' || clause.startsWith('type ');
    if (isTypeOnly) continue;

    if (isProviderSdk(spec)) {
      leaks.push({
        line: lineOf(content, m.index),
        rule: `provider-sdk import ('${spec}')`,
        text: m[0].replace(/\s+/g, ' ').trim(),
      });
    } else if (spec === 'ai') {
      const offending = LLM_CALL_FNS.filter((fn) =>
        new RegExp(`\\b${fn}\\b`).test(clause)
      );
      if (offending.length > 0) {
        leaks.push({
          line: lineOf(content, m.index),
          rule: `LLM-call import from 'ai' (${offending.join(', ')})`,
          text: m[0].replace(/\s+/g, ' ').trim(),
        });
      }
    }
  }

  // Dynamic imports: import('ai' | '@ai-sdk/*' | '@anthropic-ai/sdk').
  const dynImport = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = dynImport.exec(content)) !== null) {
    const spec = m[1];
    if (spec === 'ai' || isProviderSdk(spec)) {
      leaks.push({
        line: lineOf(content, m.index),
        rule: `dynamic import('${spec}')`,
        text: m[0].trim(),
      });
    }
  }

  return leaks;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', '__tests__'].includes(entry.name)) continue;
      out.push(...walk(full));
    } else if (
      entry.isFile() &&
      full.endsWith('.ts') &&
      !full.endsWith('.d.ts') &&
      !full.endsWith('.test.ts') &&
      !full.endsWith('.spec.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

function relPosix(abs: string): string {
  return path.relative(REPO_ROOT, abs).split(path.sep).join('/');
}

describe('LLM chokepoint guard: no direct AI-SDK imports', () => {
  it('no file outside the chokepoint imports the AI SDK', () => {
    const offenders: string[] = [];

    for (const root of SCAN_ROOTS) {
      for (const file of walk(root)) {
        const rel = relPosix(file);
        if (ALLOWLIST.has(rel)) continue;
        const leaks = findLeaks(fs.readFileSync(file, 'utf8'));
        for (const leak of leaks) {
          offenders.push(`${rel}:${leak.line}: ${leak.rule} :: ${leak.text}`);
        }
      }
    }

    if (offenders.length > 0) {
      throw new Error(
        `Direct AI-SDK usage found outside packages/ai/src/lib/llm.ts.\n` +
          `Route the call through the chokepoint (generateCompletion / generateStructuredObject / etc.)\n` +
          `so it tracks usage + debits credits. Offenders:\n  ${offenders.join('\n  ')}`
      );
    }

    expect(offenders).toEqual([]);
  });

  it('every allowlisted file still exists (no stale entries)', () => {
    // The open-source copy leaves out every `cloud/` folder, entries in them included.
    const missing = [...ALLOWLIST].filter(
      (rel) =>
        !rel.includes('/cloud/') && !fs.existsSync(path.join(REPO_ROOT, rel))
    );
    expect(missing).toEqual([]);
  });

  it('detection catches static, dynamic, and multi-line leaks', () => {
    expect(
      findLeaks(`import { createOpenAI } from '@ai-sdk/openai';`)
    ).toHaveLength(1);
    expect(
      findLeaks(`import Anthropic from '@anthropic-ai/sdk';`)
    ).toHaveLength(1);
    expect(
      findLeaks(`const { generateText } = await import('ai');`)
    ).toHaveLength(1);
    expect(findLeaks(`import { generateText } from 'ai';`)).toHaveLength(1);
    // multi-line named import
    expect(
      findLeaks(`import {\n  streamText,\n  generateText,\n} from 'ai';`)
    ).toHaveLength(1);
  });

  it('detection ignores type-only imports, comments, and non-call utilities', () => {
    expect(findLeaks(`import type { LanguageModel } from 'ai';`)).toEqual([]);
    expect(findLeaks(`import type { Foo } from '@ai-sdk/openai';`)).toEqual([]);
    // non-call utilities from 'ai' are allowed
    expect(
      findLeaks(`import { jsonSchema, type ToolSet, Output } from 'ai';`)
    ).toEqual([]);
    // commented-out / JSDoc example must not trip the guard
    expect(findLeaks(`// import { generateText } from 'ai';`)).toEqual([]);
    expect(findLeaks(`/**\n * const r = await generateText({});\n */`)).toEqual(
      []
    );
  });
});
