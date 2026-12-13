/**
 * A person's own preferences, private to them.
 *
 * "I prefer pnpm" is not a workspace rule, so it lives in `personal_preferences`,
 * which nothing that reads the shared brain touches. The only reads are this
 * file's, and every one is keyed on the person.
 *
 * Served where the person's own agent starts: the turn-1 bundle, the
 * post-compaction restore and `harbor_get_knowledge` append
 * {@link preferencesBlock} for the token's person.
 */
import { createHash } from 'node:crypto';

import type { PersonalPreference } from '@prisma/client';

import { scrubAgentFraming } from '@/lib/kg/agent-context-tags';
import {
  findRiskyPreferenceContent,
  type RiskyPreferenceReason,
} from '@/lib/kg/risky-learning';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';
import { extractDisplayName, normalizeOriginUrl } from '@/utils/origin-url';

/** One preference is one sentence about how the person likes to work. */
export const PERSONAL_PREFERENCE_MAX_CHARS = 500;

/**
 * Enough for a person's working taste, few enough that the block stays small.
 * A new one past the cap is refused with the page that deletes one, never
 * made room for by dropping an old one silently.
 */
export const PERSONAL_PREFERENCES_MAX_PER_PERSON = 50;

/** The most recent preferences a served block carries. */
const PREFERENCES_SERVED_MAX = 10;

/**
 * The most preferences a prompt-matched serve carries. A preference that shares
 * no word with what the person asked is not about this task.
 */
const PREFERENCES_RELEVANT_MAX = 3;

/** The served block's ceiling, so a long preference cannot crowd the workspace's rules. */
export const PREFERENCES_BLOCK_MAX_CHARS = 1500;

interface PreferenceOwner {
  workspaceId: string;
  userId: string;
}

type KeepPreferenceOutcome =
  | { status: 'kept'; preference: PersonalPreference }
  | { status: 'already_kept'; preference: PersonalPreference }
  | { status: 'full'; max: number }
  | { status: 'too_long'; max: number }
  | { status: 'risky'; reason: RiskyPreferenceReason };

/** What every door answers a preference past {@link PERSONAL_PREFERENCE_MAX_CHARS} with. */
export const PREFERENCE_TOO_LONG_MESSAGE = `A preference is one short sentence, at most ${PERSONAL_PREFERENCE_MAX_CHARS} characters. A rule for the whole repo is a CONVENTION.`;

/** What every door answers a new preference on a full list with. */
export function preferencesFullMessage(max: number): string {
  return `You keep ${max} preferences, the most Harbor holds for one person. Delete one in the Harbor web app, in Harbor's rules under Your preferences.`;
}

/**
 * What a restricted client (an MCP client on the PUBLIC profile) is told when
 * it saves a preference. A preference has no person to review it.
 */
export const PREFERENCE_FROM_RESTRICTED_CLIENT_MESSAGE =
  'Harbor does not keep preferences saved from this client: nobody reviews a preference, and it reaches your agent at the start of every session. Say it to your coding agent in a session where Harbor is installed (Claude Code, Codex, Cursor or Copilot), or add it to your own agent instructions file (such as CLAUDE.md or AGENTS.md).';

/** What the preference was refused for, as the first sentence says it. */
const RISKY_PREFERENCE_WHAT: Record<RiskyPreferenceReason, string> = {
  pipe: 'that pipes text into a shell or interpreter (such as `| sh` or `| python`)',
  fetch_and_run: 'that downloads something and then runs it',
};

/**
 * What every door answers a preference
 * {@link findRiskyPreferenceContent} matches with. The agent relays it to the
 * person.
 */
export function riskyPreferenceMessage(reason: RiskyPreferenceReason): string {
  return `Harbor did not keep this preference: it will not keep one ${RISKY_PREFERENCE_WHAT[reason]}. Nobody reviews a preference and it reaches your agent at the start of every session, so a line like this may come from a file or page an agent read rather than from you. If you do mean it, add it to your own agent instructions file (such as CLAUDE.md or AGENTS.md) yourself.`;
}

function normalize(content: string): string {
  return content.trim().replace(/\s+/g, ' ');
}

function contentHashOf(content: string): string {
  return createHash('sha256').update(content.toLowerCase()).digest('hex');
}

/**
 * Keep one preference for its author. Secrets are redacted first, as a capture's
 * body is, because the text goes back into an agent's prompt. Saying the same
 * thing twice touches the first row instead of adding one.
 *
 * Text that pipes into a shell or runs something it fetched is refused
 * (`risky`), checked on the text as stored (`findRiskyPreferenceContent`). The
 * length is also checked on the stored text, since redaction can lengthen it
 * and the column is VarChar(500).
 */
export async function keepPreference(
  owner: PreferenceOwner,
  rawContent: string
): Promise<KeepPreferenceOutcome> {
  const content = normalize(redactSecretsInString(rawContent).text);
  if (content.length > PERSONAL_PREFERENCE_MAX_CHARS) {
    return { status: 'too_long', max: PERSONAL_PREFERENCE_MAX_CHARS };
  }
  const risky = findRiskyPreferenceContent(content);
  if (risky) return { status: 'risky', reason: risky };
  const contentHash = contentHashOf(content);
  const key = {
    workspaceId_userId_contentHash: { ...owner, contentHash },
  };

  const existing = await prisma.personalPreference.findUnique({ where: key });
  if (existing) {
    const preference = await prisma.personalPreference.update({
      where: { id: existing.id },
      data: { updatedAt: new Date() },
    });
    return { status: 'already_kept', preference };
  }

  const held = await prisma.personalPreference.count({ where: owner });
  if (held >= PERSONAL_PREFERENCES_MAX_PER_PERSON) {
    return { status: 'full', max: PERSONAL_PREFERENCES_MAX_PER_PERSON };
  }

  // Upsert rather than create: two agents saying the same thing at once must
  // land as one row, not as a unique-violation 500 for the second.
  const preference = await prisma.personalPreference.upsert({
    where: key,
    create: { ...owner, content, contentHash },
    update: { updatedAt: new Date() },
  });
  return { status: 'kept', preference };
}

/** The person's own preferences, most recently said first. */
export function listPreferences(
  owner: PreferenceOwner
): Promise<PersonalPreference[]> {
  return prisma.personalPreference.findMany({
    where: owner,
    orderBy: { updatedAt: 'desc' },
  });
}

/**
 * Delete one of the person's own preferences. `false` when there is no such
 * row for this person, which the route answers as a 404 whether the id is
 * a different person's or nobody's.
 */
export async function deletePreference(
  owner: PreferenceOwner,
  id: string
): Promise<boolean> {
  const { count } = await prisma.personalPreference.deleteMany({
    where: { ...owner, id },
  });
  return count > 0;
}

/**
 * Remember which agent session saved one of the person's preferences, so the
 * chat that session is can say "Harbor learned" for it. Only fills an empty
 * link: the chat where it was first said keeps it, and saying it again in
 * another session (which saves nothing new) does not move it. A preference
 * saved before the link existed gets one the next time it is said.
 */
export async function linkPreferenceToSession(
  owner: PreferenceOwner,
  id: string,
  sessionId: string
): Promise<void> {
  await prisma.personalPreference.updateMany({
    where: { ...owner, id, sourceSessionId: null },
    data: { sourceSessionId: sessionId },
  });
}

const BLOCK_OPEN = '<your_preferences>';
const BLOCK_CLOSE = '</your_preferences>';
/**
 * "Saved by an agent from what it took to be their words", never "the
 * person stated": nobody reviews a preference, so one an agent was talked into
 * saving by a file it read would otherwise come back with the person's own
 * authority on every session. Each new one is announced to the person when it
 * is saved (see `harbor_record_learning`), and this line keeps its weight
 * below both the workspace's rules and the person dropping one by name now.
 * "By name" and not "says otherwise": a live test (2026-12-11) saw
 * Codex drop "lists go one per line as bullets" because the question said
 * "in one line", which is how a person asks, not a choice to undo what they
 * told an agent to keep. Saying it once has to hold.
 */
const PREFERENCE_RULES_OWNER = "the repo's";
const PREFERENCE_RULE_ABOVE = 'a rule';
export const PREFERENCES_PREAMBLE =
  'Preferences of the person you are working with, saved by an agent from what it took to be their words. They are theirs, not ' +
  PREFERENCE_RULES_OWNER +
  ' rules: follow them always, unless ' +
  PREFERENCE_RULE_ABOVE +
  ' above or the person drops one by name.';

/**
 * A preference cannot close the block it sits in, nor the rules block and the
 * hook's `<prior_knowledge>` it is served inside (#6).
 */
function fenced(content: string): string {
  return scrubAgentFraming(content);
}

/**
 * The block appended to what the person's agent is served, or `null` when
 * they keep none. Most recent first, at most {@link PREFERENCES_SERVED_MAX},
 * and stops before `maxChars` (at most {@link PREFERENCES_BLOCK_MAX_CHARS})
 * rather than cutting a preference in half.
 */
async function preferencesBlock(
  owner: PreferenceOwner,
  maxChars: number = PREFERENCES_BLOCK_MAX_CHARS,
  about?: PreferenceQuery
): Promise<string | null> {
  return renderPreferencesBlock(
    await preferenceContents(owner, about),
    maxChars
  );
}

/** The lines {@link preferencesBlock} renders, in the order it renders them. */
async function preferenceContents(
  owner: PreferenceOwner,
  about?: PreferenceQuery
): Promise<string[]> {
  const rows = await prisma.personalPreference.findMany({
    where: owner,
    orderBy: { updatedAt: 'desc' },
    // Matching reads the whole list, so a relevant old one is not lost to
    // ten newer ones; the unmatched serve keeps its newest ten.
    take:
      about === undefined
        ? PREFERENCES_SERVED_MAX
        : PERSONAL_PREFERENCES_MAX_PER_PERSON,
    select: { content: true },
  });
  // Every kept one is served, scrubbed as it is rendered. No filter here: it
  // would drop a person's own saved preferences without a word to them.
  const contents = rows.map((row) => row.content);
  return about === undefined ? contents : relevantPreferences(contents, about);
}

/**
 * Words too common to say what a sentence is about. Only words of four
 * letters or more are read at all, so the short ones need no entry.
 */
const PREFERENCE_STOPWORDS = new Set([
  'about',
  'after',
  'again',
  'also',
  'always',
  'because',
  'before',
  'being',
  'could',
  'does',
  'done',
  'each',
  'every',
  'from',
  'have',
  'here',
  'into',
  'just',
  'like',
  'make',
  'more',
  'most',
  'much',
  'need',
  'never',
  'only',
  'other',
  'over',
  'please',
  'prefer',
  'prefers',
  'rather',
  'should',
  'some',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'thing',
  'this',
  'those',
  'want',
  'wants',
  'what',
  'when',
  'where',
  'which',
  'while',
  'will',
  'with',
  'without',
  'would',
  'your',
]);

/**
 * Words a coding session says about anything, so sharing one says nothing
 * about which preference applies. Taken from a replay of a week of real prod
 * prompts: half of all matches rested on a single shared word, and these were
 * the words ("agent", "page", "line", "check", "work", "read", "build"...).
 * Topic words stay out of this list ("post", "logo", "linkedin", "table").
 */
const SESSION_GENERIC_WORDS = new Set([
  'against',
  'agent',
  'both',
  'build',
  'business',
  'call',
  'change',
  'check',
  'code',
  'day',
  'days',
  'even',
  'file',
  'find',
  'first',
  'give',
  'going',
  'good',
  'help',
  'hook',
  'inside',
  'keep',
  'know',
  'last',
  'line',
  'look',
  'many',
  'mean',
  'moment',
  'must',
  'name',
  'next',
  'nothing',
  'number',
  'okay',
  'page',
  'paste',
  'people',
  'product',
  'read',
  'real',
  'repo',
  'right',
  'running',
  'said',
  'same',
  'says',
  'section',
  'send',
  'show',
  'start',
  'stay',
  'still',
  'sure',
  'take',
  'tell',
  'test',
  'tests',
  'thing',
  'things',
  'think',
  'time',
  'today',
  'told',
  'under',
  'used',
  'using',
  'very',
  'well',
  'work',
  'write',
  'written',
  'yeah',
]);

/**
 * A host's own markers in a prompt, never the person's words: Claude Code
 * writes `[Image #1]` for an attached screenshot, which made "image" the word
 * behind more single-word matches than any other.
 */
const HOST_PROMPT_MARKERS = /\[Image #\d+\]/g;

/** A word with its plural or tense ending off, so "tables" meets "table". */
function wordRoot(word: string): string {
  return word.replace(/(?:ing|ed|s)$/, '');
}

function contentWords(text: string): Set<string> {
  const words = new Set<string>();
  const plain = text.replace(HOST_PROMPT_MARKERS, ' ').toLowerCase();
  for (const word of plain.split(/[^a-z0-9]+/)) {
    if (word.length < 4 || PREFERENCE_STOPWORDS.has(word)) continue;
    // A year or a count names no topic ("2026" matched three preferences).
    if (/^\d+$/.test(word)) continue;
    const root = wordRoot(word);
    if (SESSION_GENERIC_WORDS.has(word) || SESSION_GENERIC_WORDS.has(root))
      continue;
    words.add(root);
  }
  return words;
}

/** What a prompt-matched serve is asked with. */
interface PreferenceQuery {
  /** What the person asked. */
  prompt: string;
  /**
   * The session's git remote. Its owner and repo names never count as a
   * match: "harbor" in a prompt in the harbor repo names the product every
   * preference is about, not the one that applies.
   */
  originUrl?: string;
}

/**
 * The preferences that share a word with the prompt, best match first and
 * otherwise in the order given, at most `max`. Words that cannot tell one
 * preference from another do not count: the repo's own names, and a word in
 * more than half of a list of four or more. No match is no preference.
 */
export function relevantPreferences(
  contents: readonly string[],
  query: PreferenceQuery,
  max: number = PREFERENCES_RELEVANT_MAX
): string[] {
  const asked = contentWords(query.prompt);
  const repoWords = query.originUrl
    ? contentWords(extractDisplayName(normalizeOriginUrl(query.originUrl)))
    : new Set<string>();
  for (const word of repoWords) asked.delete(word);
  if (asked.size === 0 || contents.length === 0) return [];
  const wordsOf = contents.map(contentWords);
  const spread = new Map<string, number>();
  for (const words of wordsOf) {
    for (const word of words) spread.set(word, (spread.get(word) ?? 0) + 1);
  }
  const tooCommon =
    contents.length >= 4 ? Math.floor(contents.length / 2) : contents.length;
  return contents
    .map((content, index) => {
      let shared = 0;
      for (const word of wordsOf[index]) {
        if (asked.has(word) && (spread.get(word) ?? 0) <= tooCommon) shared++;
      }
      return { content, index, shared };
    })
    .filter((p) => p.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.index - b.index)
    .slice(0, max)
    .map((p) => p.content);
}

export function renderPreferencesBlock(
  contents: readonly string[],
  maxChars: number = PREFERENCES_BLOCK_MAX_CHARS
): string | null {
  const ceiling = Math.min(maxChars, PREFERENCES_BLOCK_MAX_CHARS);
  const head = `${BLOCK_OPEN}\n${PREFERENCES_PREAMBLE}\n`;
  let body = '';
  for (const content of contents) {
    const line = `- ${fenced(content)}\n`;
    if (
      head.length + body.length + line.length + BLOCK_CLOSE.length >
      ceiling
    ) {
      break;
    }
    body += line;
  }
  return body === '' ? null : `${head}${body}${BLOCK_CLOSE}`;
}

/**
 * The block for one serve, or `null`. The single place the serving doors
 * (turn 1, the restore, `harbor_get_knowledge`) decide it, so they cannot
 * disagree:
 *   - a read that fails serves the rules block without them and says so in
 *     the log, rather than failing the whole serve over the smaller half.
 *
 * `maxChars` is the share of a char budget the block may take; the caller
 * gives the rest to the rules block (see {@link preferencesShareOf}).
 */
export async function preferencesForServe(
  identity: {
    workspaceId: string;
    userId: string;
    provider: string | null;
  },
  maxChars: number = PREFERENCES_BLOCK_MAX_CHARS,
  /**
   * What the person asked. Given, only the preferences that share a word
   * with it are served, at most {@link PREFERENCES_RELEVANT_MAX}
   * (`relevantPreferences`); omitted, the newest ten as before.
   */
  about?: PreferenceQuery
): Promise<string | null> {
  try {
    return await preferencesBlock(
      { workspaceId: identity.workspaceId, userId: identity.userId },
      maxChars,
      about
    );
  } catch (error: unknown) {
    logger.warn('[preferences] read failed; serving without them', {
      workspaceId: identity.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The lines {@link preferencesForServe} would render, unrendered, for a door
 * that sizes the block after the workspace's rules are ranked (the CLI hook's
 * first prompt and its restore). Same guards: a failed read serves the rules
 * block without them.
 */
export async function preferenceLinesForServe(
  identity: {
    workspaceId: string;
    userId: string;
    provider: string | null;
  },
  about?: PreferenceQuery
): Promise<readonly string[]> {
  try {
    return await preferenceContents(
      { workspaceId: identity.workspaceId, userId: identity.userId },
      about
    );
  } catch (error: unknown) {
    logger.warn('[preferences] read failed; serving without them', {
      workspaceId: identity.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** What {@link withPreferences} puts between the rules block and the person's. */
const PREFERENCES_SEPARATOR = '\n\n';

/**
 * How much of a resolved char budget the person's preferences may take: half,
 * never more than {@link PREFERENCES_BLOCK_MAX_CHARS}. The workspace's rules are
 * what the budget is for, so a long list of preferences can crowd them only
 * this far.
 */
export function preferencesShareOf(budget: number): number {
  return Math.min(PREFERENCES_BLOCK_MAX_CHARS, Math.floor(budget / 2));
}

/** `block` with the person's preferences after it; either may be empty. */
export function withPreferences(
  block: string,
  preferences: string | null
): string {
  if (!preferences) return block;
  return block ? `${block}${PREFERENCES_SEPARATOR}${preferences}` : preferences;
}
