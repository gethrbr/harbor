// The open-source copy's `edition-words.ts` (`localSources` in `oss/core.config.json`).
//
// The tools build each reply from fixed sentences and the person's own text,
// and the fixed sentences already say what this server means, for one person
// on one machine. So a fixed sentence goes out exactly as the source writes it.

/** A fixed sentence of a reply, as it is sent. */
export function inEditionWords(text: string): string {
  return text;
}
