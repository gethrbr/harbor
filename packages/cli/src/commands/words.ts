// Places said in words, not flags: `harbor instructions move a1b2 to harbor`,
// `harbor skills edit cook from ./SKILL.md`. The release adds no value flags,
// because Harbor's own hook must skip exactly the flags the CLI skips to find
// the verb (`VALUE_FLAGS` in index.ts, `parity.test.ts`).

/** The words before the first keyword, and each keyword's value. */
export interface SaidWords {
  readonly rest: readonly string[];
  readonly said: ReadonlyMap<string, string>;
}

/**
 * Split `args` at its first keyword (from index `from` on, so a rule's own
 * first word is never taken as one). Each keyword's value is every word up to
 * the next keyword, joined by spaces; a keyword with no words has value ''.
 */
export function takeWords(args: readonly string[], keywords: readonly string[], from = 1): SaidWords {
  const isKey = (word: string): boolean => keywords.includes(word.toLowerCase());
  let start = args.length;
  for (let i = from; i < args.length; i += 1) {
    if (isKey(args[i]!)) {
      start = i;
      break;
    }
  }
  const said = new Map<string, string>();
  let key: string | null = null;
  let value: string[] = [];
  const close = (): void => {
    if (key !== null) said.set(key, value.join(' ').trim());
  };
  for (const word of args.slice(start)) {
    if (isKey(word)) {
      close();
      key = word.toLowerCase();
      value = [];
    } else {
      value.push(word);
    }
  }
  close();
  return { rest: args.slice(0, start), said };
}
