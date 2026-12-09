// The id a drafted guardrail is saved under, named the way the Guardrails page
// names one (`buildMatcher(draftFromMatcher(...))` in the frontend's
// `lib/api/guardrails.ts`), so a rule saved from `harbor guardrails draft` and
// the same rule saved on the page are one rule, not two.
//
// The browser bundle cannot import this file, so the page keeps its own copy.
// `frontend/app/components/km/cli-parity.test.ts` runs one table of
// matchers through both and fails on any difference.

/** A matcher as the drafts answer it: no `id` yet. */
export type DraftMatcher = Readonly<Record<string, unknown>>;

/** The server's bound on `matcher.id`, and on `GuardrailFire.candidateKey`. */
const MAX_MATCHER_ID = 120;

/** `a/b-*.ts` → `a-b-ts`, so a generated id is readable and URL-safe. */
function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || 'rule'
  );
}

/** 32-bit FNV-1a, base36, exactly 7 characters: keeps two rules off one id, hides nothing. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash.toString(36).padStart(7, '0');
}

/** The id names the whole predicate, so two rules never share one (the hook merges rules by id). */
function generatedId(base: string, distinguishing: readonly string[]): string {
  const readable = slug(base);
  const parts = distinguishing.filter((part) => part !== '');
  if (parts.length === 0 && readable === base.toLowerCase()) return readable;
  const suffix = shortHash([base, ...parts].join('\u0000'));
  const stem = readable.slice(0, MAX_MATCHER_ID - suffix.length - 1).replace(/-+$/, '');
  return `${stem}-${suffix}`;
}

/** Whitespace or commas, so a pasted list works however it was punctuated. */
function splitTokens(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const words = (value: unknown): string => (Array.isArray(value) ? value.filter((v) => typeof v === 'string').join(' ') : '');

/**
 * The matcher with its `id`, and only the fields its own kind carries: an MCP
 * tool, a file, or a command. The same fields, in the same order, as the page
 * saves.
 */
export function namedMatcher(matcher: DraftMatcher): Record<string, unknown> {
  const buckets = Array.isArray(matcher.targetClass) ? matcher.targetClass.filter((b): b is string => typeof b === 'string') : [];
  const classed = buckets.length > 0 ? { targetClass: [...buckets] } : {};

  if (typeof matcher.mcpTool === 'string') {
    const tool = matcher.mcpTool.trim();
    const server = text(matcher.mcpServer).trim();
    const writesSql = matcher.writesSql === true;
    return {
      id: generatedId(`mcp-${tool || 'any'}`, [server ? `server:${server}` : '', writesSql ? 'writes-sql' : '']),
      mcpTool: tool,
      ...(server ? { mcpServer: server } : {}),
      ...(writesSql ? { writesSql: true } : {}),
    };
  }

  if (Array.isArray(matcher.pathGlob)) {
    const tool = text(matcher.tool);
    const globs = splitTokens(words(matcher.pathGlob));
    const nots = splitTokens(words(matcher.notPathGlob));
    return {
      id: generatedId(`${tool || 'write'}-${globs[0] ?? 'any'}`, [
        globs.length > 1 ? `glob:${globs.join(' ')}` : '',
        nots.length > 0 ? `not:${nots.join(' ')}` : '',
        buckets.length > 0 ? `class:${buckets.join(' ')}` : '',
      ]),
      ...(tool ? { tool } : {}),
      pathGlob: globs,
      ...(nots.length > 0 ? { notPathGlob: nots } : {}),
      ...classed,
    };
  }

  const program = text(matcher.program).trim();
  const argv = splitTokens(words(matcher.argv));
  const flags = splitTokens(words(matcher.flags));
  const anyFlags = splitTokens(words(matcher.anyFlags));
  const notFlags = splitTokens(words(matcher.notFlags));
  const afterToken = text(matcher.afterToken).trim();
  const positional = typeof matcher.minPositional === 'number' ? matcher.minPositional : Number.NaN;
  return {
    id: generatedId(`${program}-${argv.join('-') || 'any'}`, [
      flags.length > 0 ? `flags:${flags.join(' ')}` : '',
      anyFlags.length > 0 ? `any:${anyFlags.join(' ')}` : '',
      notFlags.length > 0 ? `not:${notFlags.join(' ')}` : '',
      afterToken ? `after:${afterToken}` : '',
      Number.isInteger(positional) ? `min:${positional}` : '',
      buckets.length > 0 ? `class:${buckets.join(' ')}` : '',
    ]),
    program,
    ...(argv.length > 0 ? { argv } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(anyFlags.length > 0 ? { anyFlags } : {}),
    ...(notFlags.length > 0 ? { notFlags } : {}),
    ...(afterToken ? { afterToken } : {}),
    ...(Number.isInteger(positional) ? { minPositional: positional } : {}),
    ...classed,
  };
}
