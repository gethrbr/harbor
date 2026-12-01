/**
 * Replace every email address in program-written text with `<email>`.
 *
 * The local part is read at most 64 characters back from the `@` (the RFC
 * limit), which keeps the scan linear: an unbounded local part costs quadratic
 * time on a long run of letters and dots with no `@`. Each match is then
 * extended left over the rest of its local part, so a longer one is still
 * removed whole. `packages/ai/src/lib/pii-detect.ts` does the same for the
 * model boundary.
 */
const EMAIL = /[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)+/g;
const LOCAL_CHAR = /[\w.+-]/;

export function scrubEmails(text: string): string {
  let out = '';
  let previousEnd = 0;
  for (const m of text.matchAll(EMAIL)) {
    if (m.index === undefined) continue;
    let start = m.index;
    while (start > previousEnd && LOCAL_CHAR.test(text[start - 1]!)) start -= 1;
    out += `${text.slice(previousEnd, start)}<email>`;
    previousEnd = m.index + m[0].length;
  }
  return out + text.slice(previousEnd);
}
