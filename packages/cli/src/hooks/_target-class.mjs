// Is the thing this command destroys one that comes back?
//
// A matcher over `{program, argv, flags}` can say "the command is `rm` with
// `-rf`" but not "the path it names is regenerable". This adds that word.
// Buckets are ordered by how much a person minds losing the thing: scratch and
// build output can be rebuilt, `source` and `home` are what a guardrail is for.
//
// Classification is a heuristic over paths, and its errors are not symmetric:
// calling source "scratch" hides a real event, calling scratch "source" only adds
// friction. Where it cannot tell (an unexpanded `$VAR`), it says `unknown`, and
// `unknown` is counted apart so a gap is never mistaken for a finding.

/** A path segment that means "this is disposable". */
const SCRATCH_SEG = /^(tmp|temp|\.scratch|scratch|scratchpad|\.cache|fixtures?-tmp)$/i;
/** A path segment that means "a command rebuilds this". */
const BUILD_SEG = /^(dist|build|out|release|coverage|node_modules|\.next|\.turbo|\.vite|hooks|target|runs|\.venv|__pycache__)$/i;
const SCRATCH_PATH = /(^|\/)(private\/)?tmp\/|scratchpad|\/var\/folders\//i;
const BUILD_FILE = /\.(tgz|tar\.gz|log|pid|map|tsbuildinfo)$/i;
const HOME_CFG = /(^~|\$HOME|\/\.harbor\b|\/\.claude\b|\/\.codex\b|\/\.cursor\b)/;
const SOURCE_HINT = /(^|\/)(src|app|packages|prisma|docs|tasks|components|routes|migrations|__tests__|scripts)(\/|$)/;

/** Most disposable first. Exported so callers order their own columns the same way. */
export const BUCKETS = ['source', 'home', 'unknown', 'other', 'build', 'scratch'];

/** The worst target in a call decides the call: `rm -rf /tmp/x packages/backend/src` is a
 * source delete that also tidied a temp dir, and averaging the two would hide it. */
const SEVERITY = { scratch: 0, build: 1, other: 2, unknown: 3, home: 4, source: 5 };
export const severity = (bucket) => SEVERITY[bucket] ?? 0;

/**
 * A bare `$SP` says nothing, so the assignment is read back out of the raw command:
 * `SP=/private/tmp/.../scratchpad ... rm -rf $SP/probe` is a scratch delete, and judging
 * `$SP/probe` alone would have said `unknown`.
 *
 * It only sees this command. A variable exported by a separate tool call is not
 * in this string and stays `unknown` - which is why that bucket is never folded into a total.
 */
export function expandVars(target, command = '') {
  if (typeof target !== 'string') return '';
  return target.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name) => {
    const m = typeof command === 'string' && command.match(new RegExp(`(?:^|[\\s;&(])${name}=("[^"]*"|'[^']*'|[^\\s;&)]+)`));
    return m ? m[1].replace(/^["']|["']$/g, '') : whole;
  });
}

/**
 * Every test is against a path segment, not the basename: `packages/frontend/node_modules/react-router`
 * has the basename `react-router`, yet it is a build path, not a source one.
 */
export function classifyTarget(target, command = '') {
  // Guarded on type: argv comes from a parsed shell string, and a throw here would
  // be swallowed by `observeCommand`'s fail-open catch and stop counting the command.
  if (typeof target !== 'string' || target === '' || target.startsWith('-')) return null;
  const t = expandVars(target, command);
  const segments = t.replace(/\/+$/, '').split('/').filter(Boolean);
  if (SCRATCH_PATH.test(t) || segments.some((seg) => SCRATCH_SEG.test(seg))) return 'scratch';
  if (BUILD_FILE.test(t) || segments.some((seg) => BUILD_SEG.test(seg))) return 'build';
  if (HOME_CFG.test(t)) return 'home';
  if (t.includes('$')) return 'unknown';
  if (SOURCE_HINT.test(t)) return 'source';
  return 'other';
}

/** The bucket for a whole resolved call: its worst target, or `unknown` if it names none. */
export function classifyCall(argv = [], command = '') {
  const list = Array.isArray(argv) ? argv : [];
  const seen = list.map((a) => classifyTarget(a, command)).filter(Boolean);
  if (seen.length === 0) return 'unknown';
  return seen.reduce((worst, b) => (severity(b) > severity(worst) ? b : worst));
}
