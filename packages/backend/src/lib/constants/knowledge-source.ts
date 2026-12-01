/**
 * The one ceiling on how much of an uploaded or pasted document we store.
 *
 * Both `knowledge-source.controller.ts` (uploads) and
 * `createKnowledgeSourceSchema` (pastes) use it.
 *
 * The two paths behave differently at the boundary, on purpose. A paste over
 * the limit is a 400 the dialog shows. An upload over it is truncated, because
 * a 60-page PDF is a normal thing to drop and refusing it would be worse than
 * reading most of it. Truncation is the only silent one, which is why the row
 * says so (`contentTruncatedAt`).
 *
 * 500,000 characters is about 120 PDF pages. A long document is read in parts
 * (`lib/knowledge/extract-rules.ts`), so storing more of it means reading more
 * of it.
 */
export const MAX_SOURCE_CONTENT_CHARS = 500_000;

/**
 * Was this stored body cut at the ceiling?
 *
 * Derived rather than stored: recording it at write time would be a migration,
 * and the fact is recoverable from the body itself. The one imprecision is a
 * document whose text is exactly `MAX_SOURCE_CONTENT_CHARS` long - it reports as
 * truncated when nothing was lost. That is why the copy this drives says "only
 * the first N characters are stored", which stays true in both cases, rather
 * than naming a number of dropped characters, which would not.
 */
export function isContentTruncated(chars: number | null | undefined): boolean {
  return (chars ?? 0) >= MAX_SOURCE_CONTENT_CHARS;
}

/**
 * The longest page address Harbor takes: what a person may type into the
 * dialog (`webAddress`), and what a site's sitemap or links may hand it as a
 * page (`inScope` in `site-pages.ts`, security).
 */
export const MAX_SOURCE_URL_CHARS = 2000;

/**
 * The text rule extraction reads: the whole stored body, or its first
 * `readChars` when the edition caps it (`UsageCaps.sourceReadChars`). The
 * whole body stays stored and searchable either way.
 */
export function readUpTo(text: string, readChars: number | null): string {
  return readChars === null ? text : text.slice(0, readChars);
}

/**
 * For the row: the read cap when the stored body is longer than it, else
 * `null`. A body of exactly the cap was read whole. Derived from the cap of
 * the moment, like `contentTruncatedAt` is derived from the length: when the
 * cap goes, the note goes and a Re-sync reads the rest.
 */
export function contentReadTo(
  chars: number | null | undefined,
  readChars: number | null
): number | null {
  if (readChars === null) return null;
  return (chars ?? 0) > readChars ? readChars : null;
}
