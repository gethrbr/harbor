/**
 * A chat's title with no model, the same rule as the CLI's `hooks/_title.mjs` (which
 * `harbor threads` prints as `title`): the first substantive ask, cleaned, else
 * "<agent> chat in <repo>". The page uses the CLI's title; this reads the prompts an older
 * CLI kept, so the list still names chats by what they are about. Keep the word lists in
 * step with `_title.mjs`.
 */

/** About how long a title is: cut at the last word that fits. */
export const TITLE_MAX = 48;

const REPLY_WORDS = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "ya",
  "yea",
  "ok",
  "okay",
  "k",
  "kk",
  "sure",
  "fine",
  "right",
  "no",
  "nope",
  "nah",
  "go",
  "goo",
  "gooo",
  "continue",
  "cont",
  "proceed",
  "next",
  "again",
  "more",
  "resume",
  "carry",
  "keep",
  "going",
  "yalla",
  "yala",
  "lets",
  "let's",
  "let",
  "think",
  "so",
  "sounds",
  "good",
  "great",
  "cool",
  "nice",
  "perfect",
  "awesome",
  "amazing",
  "wow",
  "love",
  "sexy",
  "beautiful",
  "lgtm",
  "thanks",
  "thank",
  "thx",
  "ty",
  "agreed",
  "agree",
  "approve",
  "approved",
  "done",
  "hi",
  "hey",
  "hello",
  "yo",
  "sup",
  "morning",
  "please",
  "pls",
  "plz",
  "do",
  "it",
  "that",
  "this",
  "them",
  "all",
  "both",
  "one",
  "two",
  "three",
  "first",
  "second",
  "the",
  "rest",
  "same",
  "also",
  "too",
  "and",
  "then",
  "now",
  "just",
  "ahead",
  "on",
  "with",
  "what",
  "about",
  "you",
  "u",
  "we",
  "i",
  "me",
  "is",
  "are",
  "a",
  "an",
  "to",
  "of",
  "for",
  "merge",
  "push",
  "ship",
  "fix",
  "fixed",
  "כן",
  "לא",
  "יאללה",
  "יאלה",
  "אוקיי",
  "אוקי",
  "אוק",
  "סבבה",
  "טוב",
  "יופי",
  "אחלה",
  "מעולה",
  "בסדר",
  "תמשיך",
  "המשך",
  "קדימה",
  "תודה",
  "היי",
  "הי",
  "שלום",
  "נו",
  "וואו",
  "מדהים",
  "בדיוק",
  "נכון",
  "תעשה",
  "את",
  "זה",
  "הכל",
  "כל",
  "גם",
  "עכשיו",
  "אז",
  "ו",
  "בבקשה",
  "רגע",
  "מגניב",
  "מושלם",
  "אש",
]);

const STOP_WORDS = new Set([
  ...REPLY_WORDS,
  "be",
  "can",
  "could",
  "would",
  "should",
  "will",
  "my",
  "our",
  "your",
  "its",
  "it's",
  "in",
  "at",
  "by",
  "or",
  "but",
  "if",
  "as",
  "from",
  "into",
  "there",
  "here",
  "they",
  "he",
  "she",
  "his",
  "her",
  "was",
  "were",
  "been",
  "have",
  "has",
  "had",
  "did",
  "does",
  "want",
  "need",
  "like",
  "some",
  "any",
  "how",
  "why",
  "when",
  "where",
  "which",
  "who",
  "not",
  "dont",
  "don't",
  "im",
  "i'm",
  "us",
  "btw",
  "really",
  "very",
  "thing",
  "things",
  "של",
  "על",
  "עם",
  "אני",
  "אתה",
  "אנחנו",
  "מה",
  "איך",
  "למה",
  "זאת",
  "הזה",
  "הזאת",
  "יש",
  "אין",
  "רק",
  "עוד",
]);

const OPENING_VERBS = new Set([
  "add",
  "audit",
  "build",
  "change",
  "check",
  "clean",
  "compare",
  "create",
  "debug",
  "delete",
  "deploy",
  "design",
  "draft",
  "explain",
  "find",
  "fix",
  "generate",
  "help",
  "implement",
  "improve",
  "investigate",
  "list",
  "look",
  "make",
  "migrate",
  "move",
  "open",
  "plan",
  "post",
  "refactor",
  "remove",
  "rename",
  "research",
  "review",
  "rewrite",
  "run",
  "search",
  "send",
  "set",
  "setup",
  "show",
  "split",
  "start",
  "summarize",
  "test",
  "update",
  "upgrade",
  "write",
  "ship",
  "merge",
  "push",
  "publish",
  "release",
  "rebase",
  "commit",
  "install",
  "upload",
  "translate",
  "port",
  "copy",
  "clone",
  "analyze",
  "analyse",
  "prepare",
  "organize",
  "format",
  "polish",
  "mock",
  "sketch",
  "measure",
  "benchmark",
  "profile",
  "simplify",
  "tighten",
  "put",
  "get",
  "give",
  "tell",
  "read",
  "go",
  "why",
  "how",
  "what",
  "where",
  "which",
  "can",
  "should",
  "is",
  "are",
  "does",
  "do",
  "תבנה",
  "תוסיף",
  "תתקן",
  "תמצא",
  "תבדוק",
  "תכתוב",
  "תסביר",
  "תעדכן",
  "תמחק",
  "תעביר",
  "תחשוב",
  "תראה",
  "תכין",
]);

const LEADING_FILLER = [
  "i want you to",
  "i need you to",
  "i need us to",
  "i want us to",
  "i would like you to",
  "i would like to",
  "can you please",
  "could you please",
  "can u please",
  "can you",
  "could you",
  "can u",
  "would you",
  "will you",
  "please",
  "pls",
  "plz",
  "ok so",
  "okay so",
  "ok and",
  "ok",
  "okay",
  "so",
  "and",
  "also",
  "btw",
  "by the way",
  "yalla",
  "yala",
  "hey",
  "hi",
  "now",
  "alright",
  "great",
  "cool",
  "nice",
  "sure",
  "yes",
  "yeah",
  "one last thing",
  "one more thing",
  "quick one",
  "i want to",
  "i need to",
  "we need to",
  "lets",
  "let's",
  "let us",
  "i think",
  "but",
  "well",
  "just",
  "then",
  "יאללה",
  "אוקיי",
  "אז",
  "בבקשה",
  "תקשיב",
  "רגע",
];

const DANGLING = new Set([
  "the",
  "a",
  "an",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "from",
  "by",
  "with",
  "and",
  "or",
  "but",
  "so",
  "its",
  "it's",
  "my",
  "our",
  "your",
  "their",
  "is",
  "are",
  "was",
  "i",
  "we",
  "you",
  "u",
  "if",
  "that",
  "as",
  "than",
  "של",
  "על",
  "עם",
  "את",
  "ו",
  "או",
  "אם",
  "כי",
  "זה",
  "אני",
]);

const HARBOR_COMMAND = /^\s*\/?handoff(?:\s+pick\b.*)?\s*$/i;
const NOT_THE_PERSON =
  /^\s*(?:<|\[Request interrupted|This session is being continued|Caveat:|Harbor moved this chat|This chat carries on from)/i;
const SHELL_LINE =
  /^\s*(?:\$\s*)?(?:npm|npx|pnpm|yarn|bun|git|gh|cd|node|brew|curl|wget|docker|ls|cat|sudo|python3?|pip3?|bash|sh)\s+\S|&&|\|\s*(?:grep|jq|head|tail)\b/;

function fileNameOf(text: string): string | null {
  const last = text.trim().split(/[\\/]/).filter(Boolean).pop() ?? "";
  return /^[\w@+-][\w.@+-]*\.[A-Za-z]\w{0,7}$/.test(last) ? last : null;
}

/** An ask made plain: code, links, paths (to a file's name), image marks and markdown out. */
export function plainAsk(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/\[Image #\d+\]/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/\bwww\.\S+/gi, " ")
    .replace(/`([^`]*)`/g, (_, code: string) => fileNameOf(code) ?? code)
    .replace(
      /(?:~|\.{1,2})?(?:\/[\w.@+-]+){2,}\/?/g,
      (path) => fileNameOf(path) ?? " ",
    )
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+•>]|\d{1,3}[.)])\s+/gm, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/[*_~]{1,2}(\S[^*_~]*?)[*_~]{1,2}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function wordsOf(plain: string): string[] {
  return plain
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}']+$/gu, ""))
    .filter((w) => w !== "");
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function withoutFiller(text: string): string {
  let rest = text.trim();
  for (let round = 0; round < 6; round += 1) {
    const lower = rest.toLowerCase();
    const filler = LEADING_FILLER.find(
      (f) =>
        lower === f ||
        new RegExp(`^${escaped(f)}(?=[\\s,.!:;-])`, "u").test(lower),
    );
    if (filler === undefined) break;
    rest = rest.slice(filler.length).replace(/^[\s,.!:;-]+/u, "");
  }
  return rest;
}

/** Why an ask is no title, or null when it is one. */
export function skipReason(text: string): string | null {
  const raw = text.trim();
  if (raw === "") return "empty";
  if (raw.startsWith("/")) return "slash command";
  if (HARBOR_COMMAND.test(raw)) return "Harbor command";
  if (NOT_THE_PERSON.test(raw)) return "not the person";
  if (SHELL_LINE.test(raw)) return "code";
  const plain = plainAsk(raw);
  const words = wordsOf(plain);
  if (words.length === 0) return "empty";
  if (words.every((w) => REPLY_WORDS.has(w))) return "reply";
  const meaningful = words.filter((w) => !STOP_WORDS.has(w));
  if (meaningful.length >= 4) return null;
  const opening = wordsOf(withoutFiller(plain))[0] ?? "";
  if (
    OPENING_VERBS.has(opening) &&
    meaningful.filter((w) => w !== opening).length >= 1
  ) {
    return null;
  }
  if (/\?/.test(plain) && meaningful.length >= 2) return null;
  return "too short";
}

/** An ask made a title: plain, filler off, capital first, cut at a word near {@link TITLE_MAX}. */
export function cleanTitle(text: string, max: number = TITLE_MAX): string {
  let title = withoutFiller(plainAsk(text))
    .replace(/(^|\s)(?:please|pls|plz|בבקשה)(?=[\s,.!?]|$)/giu, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .trim();
  const first = /^(.{12,}?[.!?])\s/u.exec(title);
  if (first?.[1]) title = first[1];
  if (title.length > max) {
    const cut = title.slice(0, max + 1);
    const space = cut.lastIndexOf(" ");
    title = space > max / 2 ? cut.slice(0, space) : title.slice(0, max);
  }
  const words = title.replace(/[\s.,;:!?…'"`([{-]+$/u, "").split(" ");
  while (
    words.length > 2 &&
    DANGLING.has(
      (words[words.length - 1] ?? "").toLowerCase().replace(/[^\p{L}']/gu, ""),
    )
  ) {
    words.pop();
  }
  title = words.join(" ").replace(/[\s.,;:!?…'"`([{-]+$/u, "");
  return title.charAt(0).toLocaleUpperCase() + title.slice(1);
}

/** "Claude Code chat in harbor": a chat with no ask that names it. */
export function fallbackTitle(agent: string, repo: string | null): string {
  return repo ? `${agent} chat in ${repo}` : `${agent} chat`;
}

/** A chat's title from its asks, oldest first: the first substantive one, else the fallback. */
export function chatTitle(
  asks: readonly string[],
  agent: string,
  repo: string | null,
): string {
  for (const ask of asks) {
    if (skipReason(ask) !== null) continue;
    const title = cleanTitle(ask);
    if (title !== "") return title;
  }
  return fallbackTitle(agent, repo);
}
