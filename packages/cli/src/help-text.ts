// What `harbor <verb> --help` and a mistyped verb print: one command's part of
// the help, and the nearest real command. Both read the same help text the
// bare `harbor help` prints, so they can never disagree with it.

/**
 * The lines of `help` that describe `verb`: its own entry and the indented
 * lines under it. Null when the help has no entry for it.
 */
export function helpForVerb(help: string, verb: string): string | null {
  const lines = help.split('\n');
  const entry = new RegExp(`^  harbor ${verb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
  const picked: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (/^ {2}harbor /.test(line)) inside = entry.test(line);
    else if (!/^ {3,}\S/.test(line)) inside = false;
    if (inside) picked.push(line);
  }
  return picked.length > 0 ? `${picked.join('\n')}\n` : null;
}

/**
 * Edit distance with two swapped neighbours counted as one edit (`josn` is one from `json`),
 * capped: anything past `cap` is reported as `cap + 1`.
 */
function distance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, before[j - 2]! + 1);
      current.push(best);
    }
    before = previous;
    previous = current;
  }
  return Math.min(previous[b.length]!, cap + 1);
}

/** The real command a mistyped one most likely meant, or null when none is close. */
export function suggestVerb(typed: string, verbs: readonly string[]): string | null {
  const word = typed.toLowerCase();
  const prefixed = verbs.filter((verb) => word.length >= 3 && verb.startsWith(word));
  if (prefixed.length === 1) return prefixed[0]!;
  const cap = word.length <= 4 ? 1 : 2;
  let best: string | null = null;
  let bestDistance = cap + 1;
  for (const verb of verbs) {
    const d = distance(word, verb, cap);
    if (d < bestDistance) {
      best = verb;
      bestDistance = d;
    }
  }
  return best;
}

/**
 * Every flag a harbor command reads, found in the source (`flags.x`, `flags['x']`) plus the few
 * read another way (`--debug` off argv, and the binary's own entry flags).
 */
export const KNOWN_FLAGS: readonly string[] = [
  'agent', 'all', 'antigravity', 'archived', 'at', 'because', 'capture', 'check', 'clear-cache', 'cloud', 'codex', 'copilot', 'cursor', 'cwd', 'days', 'gemini', 'opencode',
  'debug', 'docker', 'file', 'files', 'global', 'harbor-daily', 'harbor-guardrail-refresh', 'headless', 'help', 'image', 'import-rules',
  'exclude', 'json', 'last', 'left-off', 'list', 'local', 'no-bind', 'no-browser', 'no-codex', 'no-copilot', 'no-cursor', 'no-gemini', 'no-opencode', 'no-antigravity',
  'no-import-rules', 'offline', 'plugin', 'project', 'purge', 'receipt', 'repo', 'send', 'server',
  'server-package', 'share', 'space', 'to-me', 'turn', 'verbose', 'version', 'workspace', 'yes',
];

/** Keys `parseArgs` stores beside the flags. */
const NOT_TYPED = new Set(['helpFor', 'unknownVerb']);

/**
 * A typed flag that is not a real one but sits one or two letters from one (`--josn`), with the
 * flag it most likely meant. Only a near miss is reported: an unknown flag far from every real
 * one is left alone, so a flag this list does not know yet keeps working.
 */
export function mistypedFlag(flags: Readonly<Record<string, unknown>>): { typed: string; meant: string } | null {
  for (const typed of Object.keys(flags)) {
    if (NOT_TYPED.has(typed) || typed.length < 3 || KNOWN_FLAGS.includes(typed)) continue;
    const cap = typed.length <= 4 ? 1 : 2;
    let meant: string | null = null;
    let best = cap + 1;
    for (const known of KNOWN_FLAGS) {
      const d = distance(typed, known, cap);
      if (d < best) {
        meant = known;
        best = d;
      }
    }
    if (meant !== null) return { typed, meant };
  }
  return null;
}
