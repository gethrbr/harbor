// Low-signal recall gate. `POST /context/session-bundle` applies it so a first
// prompt that is attachment-only or too thin does not inject noise. Pure, no IO.

// Stopwords + greetings + interrogatives + low-signal filler. Intentionally
// generous: over-stripping only costs a fetch the backend df-gate would have
// dropped anyway; under-stripping is what lets a thin turn inject noise.
export const STOPWORDS: ReadonlySet<string> = new Set([
  // articles / determiners / conjunctions / prepositions
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'if',
  'then',
  'else',
  'so',
  'as',
  'of',
  'to',
  'in',
  'on',
  'at',
  'by',
  'for',
  'with',
  'from',
  'into',
  'onto',
  'about',
  'over',
  'under',
  'out',
  'up',
  'off',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'here',
  'there',
  'all',
  'any',
  'some',
  'no',
  'not',
  // pronouns
  'i',
  'im',
  'me',
  'my',
  'mine',
  'we',
  'us',
  'our',
  'ours',
  'you',
  'your',
  'yours',
  'he',
  'him',
  'his',
  'she',
  'her',
  'they',
  'them',
  'their',
  // greetings / politeness / acks
  'hi',
  'hey',
  'hello',
  'yo',
  'thanks',
  'thank',
  'thankyou',
  'please',
  'pls',
  'ok',
  'okay',
  'kk',
  'yeah',
  'yep',
  'yes',
  'nope',
  'sure',
  'cool',
  'nice',
  'great',
  'lol',
  'hmm',
  'oh',
  'ah',
  'well',
  'btw',
  'fyi',
  'actually',
  // interrogatives / modals / aux verbs
  'what',
  'whats',
  'why',
  'how',
  'when',
  'where',
  'who',
  'which',
  'whom',
  'can',
  'could',
  'would',
  'should',
  'shall',
  'will',
  'wont',
  'cant',
  'do',
  'does',
  'did',
  'is',
  'are',
  'am',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'having',
  'may',
  'might',
  'must',
  // common low-signal verbs / filler
  'get',
  'got',
  'make',
  'made',
  'let',
  'lets',
  'just',
  'like',
  'want',
  'need',
  'try',
  'use',
  'using',
  'go',
  'going',
  'now',
  'also',
  'really',
  'very',
  'much',
  'more',
  'most',
  'than',
  'too',
  'still',
  'again',
  'back',
  'think',
  'know',
  'see',
  'look',
  'looks',
  'tell',
  'show',
  'give',
  'take',
  'thing',
  'things',
  'stuff',
  'something',
  'anything',
  'everything',
  'one',
  'ones',
  'way',
  'ways',
  'bit',
  'lot',
  'good',
  'bad',
  'right',
  'wrong',
]);

/**
 * Lowercase, split on non-alphanumerics, drop single-character tokens (almost
 * always noise; real tech tokens - `ui`, `db`, `ci`, `401` - are >= 2 chars).
 * Order-preserving, not deduped.
 */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Content tokens: tokenized, stopword-stripped, deduped (order kept). The
 * "distinctive signal" of a message.
 */
export function distinctiveTokens(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of tokenize(text)) {
    if (STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

// Extensions we treat as opaque attachments the model must READ (not recall on).
const ATTACHMENT_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|bmp|heic|heif|avif|pdf)$/i;

type RecallSignalReason = 'attachment' | 'thin-text';

interface RecallSignal {
  /** The turn references an opaque attachment, or is too thin to query. */
  readonly lowSignal: boolean;
  /** Why - drives telemetry / which nudge to show. `null` when normal. */
  readonly reason: RecallSignalReason | null;
  /** Text to actually run recall on: image/PDF `@`-mentions removed. */
  readonly queryText: string;
  /** `queryText` has >= 1 distinctive token after stripping stopwords. */
  readonly hasQueryableText: boolean;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Strip image/PDF `@<path>` mentions from `text`, returning the cleaned text and
 * whether any were present. A mention starts at `@` at offset 0 or after
 * whitespace and runs to the next unescaped whitespace; `\ ` escapes a space.
 * Only mentions whose path ends in an attachment extension are stripped -
 * code-file / bare `@word` mentions survive verbatim.
 */
export function stripAttachmentMentions(text: string): {
  readonly stripped: string;
  readonly hadAttachment: boolean;
} {
  const pieces: string[] = [];
  let cursor = 0;
  let hadAttachment = false;
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor);
    if (at === -1) {
      pieces.push(text.slice(cursor));
      break;
    }
    // `@` must be at offset 0 or right after whitespace to open a mention.
    if (at > 0 && !isWhitespace(text[at - 1] ?? '')) {
      pieces.push(text.slice(cursor, at + 1));
      cursor = at + 1;
      continue;
    }
    let i = at + 1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === undefined) break;
      if (ch === '\\' && text[i + 1] === ' ') {
        i += 2;
        continue;
      }
      if (isWhitespace(ch)) break;
      i += 1;
    }
    const rawPath = text.slice(at + 1, i);
    const path = rawPath.replace(/\\ /g, ' ');
    if (rawPath.length > 0 && ATTACHMENT_EXT_RE.test(path)) {
      // Drop the attachment mention (keep the text before it).
      pieces.push(text.slice(cursor, at));
      hadAttachment = true;
      cursor = i;
    } else {
      // Not an attachment - keep the `@...` run verbatim.
      pieces.push(text.slice(cursor, i));
      cursor = i;
    }
  }
  // The first replace leaves no run of spaces and tabs longer than one, so the
  // second needs only one blank before a newline.
  const stripped = pieces
    .join('')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]\n/g, '\n')
    .trim();
  return { stripped, hadAttachment };
}

/**
 * Assess whether a first-message turn is too low-signal for a blind KG push -
 * because it references an opaque attachment, or (after stripping attachments +
 * stopwords) has NO distinctive tokens left to query. Returns the
 * attachment-stripped `queryText` the caller should run recall on. Pure - the
 * caller decides what to do with the verdict (the endpoint returns 204).
 */
export function assessRecallSignal(text: string): RecallSignal {
  const { stripped, hadAttachment } = stripAttachmentMentions(text);
  const hasQueryableText = distinctiveTokens(stripped).length > 0;
  if (hadAttachment) {
    return {
      lowSignal: true,
      reason: 'attachment',
      queryText: stripped,
      hasQueryableText,
    };
  }
  if (!hasQueryableText) {
    return {
      lowSignal: true,
      reason: 'thin-text',
      queryText: stripped,
      hasQueryableText: false,
    };
  }
  return {
    lowSignal: false,
    reason: null,
    queryText: stripped,
    hasQueryableText: true,
  };
}
