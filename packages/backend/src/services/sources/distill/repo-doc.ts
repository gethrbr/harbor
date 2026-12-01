/**
 * What counts as a REPO DOCUMENT - the path rule and the title rule, shared by
 * the GitHub and GitLab markdown arms.
 *
 * Shared rather than restated in each normalizer, and this is not tidiness: the
 * path rule is read in TWO places per provider - the dispatch pre-fetch gate
 * decides which files to buy, and the connector's `match` decides which to keep.
 * If those two ever disagreed, we would spend an API call on a file we then
 * silently dropped, which is the expensive half of trap
 *
 * Pure and free: no DB, no API, no LLM. Safe to call from `match()`.
 */

/**
 * Markdown we read. Deliberately extension-only and case-insensitive - `.md` and
 * `.mdx`. Everything else in a repo is code, config, or binary.
 */
const MARKDOWN_PATH = /\.mdx?$/i;

/**
 * Paths that are markdown but are never a repo's durable knowledge: vendored
 * dependencies, build output, CI templates, and the forge's own chrome (issue
 * and PR/MR templates, the community health files).
 *
 * This is the doc arm's free firehose breaker - the twin of the PR arm's
 * bot-author drop - and it matters more than it looks: `node_modules` alone can
 * carry thousands of `.md` files, and one vendored README would otherwise cost a
 * real LLM call for knowledge the repo's authors never wrote.
 */
const EXCLUDED_DOC_PATH =
  /(?:^|\/)(?:node_modules|dist|build|out|coverage|vendor|third_party|\.git|\.github\/(?:workflows|ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE)|\.gitlab\/(?:issue_templates|merge_request_templates))(?:\/|$)/i;

/**
 * A repo's agent-rules file (the RULES arm).
 *
 * A rules file has to be identifiable, not merely readable: it answers to its
 * own consent toggle and its own prompt pair, which "it ends in `.md`" cannot
 * express.
 *
 * It is a closed list of well-known filenames rather than a heuristic: "any file
 * with `rules` in its name" would sweep up `firewall-rules.md` and lint configs,
 * and a config distilled under a prompt that says "every line is an atomic
 * rule" yields junk atoms. New agent tools are added here, one name at a time.
 */
const AGENT_RULES_PATH = new RegExp(
  [
    // Claude Code, OpenAI Codex, Cursor's single-file format: root or nested
    // (monorepos put one per package, and a nested file is as authoritative as the root one).
    String.raw`(?:^|/)(?:CLAUDE\.md|AGENTS\.md|\.cursorrules)$`,
    // Cursor's rules directory of `.mdc` files. `.mdc` does not match
    // `MARKDOWN_PATH` (`/\.mdx?$/`), so only this pattern reads them.
    String.raw`(?:^|/)\.cursor/rules/.+\.mdc$`,
    // GitHub Copilot. Survives EXCLUDED_DOC_PATH, which only bars `.github`'s
    // workflows and issue/PR templates.
    String.raw`(?:^|/)\.github/copilot-instructions\.md$`,
  ].join('|'),
  'i'
);

/**
 * Is this path a repo's agent-rules file? Pure, free, single definition - shared
 * by the dispatch pre-fetch gate and the connector's `match`, for the same reason
 * `isRepoDocPath` is (trap: two path rules that can disagree).
 */
export function isAgentRulesPath(path: string): boolean {
  if (EXCLUDED_DOC_PATH.test(path)) return false;
  return AGENT_RULES_PATH.test(path);
}

/**
 * Is this path a repo document worth reading? Pure, free, single definition.
 *
 * Disjoint from `isAgentRulesPath` by construction: a file matching both would
 * answer to two consent toggles and two prompt pairs, with the winner decided
 * by whichever branch a caller tested first. So a rules file leaves the doc arm,
 * and exactly one toggle and one prompt pair own any path.
 *
 * Consequence: a repo with `__docs__` on and `__rules__` off does not read its
 * `CLAUDE.md`. Both toggles are fail-closed, so this narrows granted consent
 * rather than widening it.
 */
export function isRepoDocPath(path: string): boolean {
  if (!MARKDOWN_PATH.test(path)) return false;
  if (EXCLUDED_DOC_PATH.test(path)) return false;
  if (AGENT_RULES_PATH.test(path)) return false;
  if (HARBOR_WRITTEN_DIR.test(path)) return false;
  return true;
}

/**
 * The directories the retired sync wrote into a repo (documents and skills,
 * gone from the CLI in harborloop 0.6.0). Repos keep what was committed, so the
 * doc arm still skips them.
 *
 * A file there is something Harbor already holds, synced out. `init` tells
 * people to commit these files, so with the doc arm on, a push read Harbor's
 * own documents and skills back in as proposals about themselves.
 */
const HARBOR_WRITTEN_DIR = /(?:^|\/)\.claude\/(?:docs|skills)\//;

/**
 * What KIND of repo file this is, or `null` for one we never read.
 *
 * The single classifier both sides of the arm call - the dispatch gate (to decide
 * which files to buy, and under which consent) and the connector's `match` (to
 * decide which to keep, and with which prompts). One function rather than two
 * call sites each running their own pair of predicates in their own order: the
 * classes are disjoint, and this is where that is enforced instead of assumed.
 */
export type RepoFileKind = 'doc' | 'rules';

export function classifyRepoPath(path: string): RepoFileKind | null {
  if (isAgentRulesPath(path)) return 'rules';
  if (isRepoDocPath(path)) return 'doc';
  return null;
}

/** One readable file a push touched, with the arm that owns it. Both providers. */
export interface ChangedRepoFile {
  path: string;
  kind: RepoFileKind;
}

/**
 * The document's title for the distiller: its first H1 if it has one, else the
 * filename. A doc's own heading is a better name than its path, and the section
 * text is prefixed with it (`sectionizeNodes`), so it frames the whole document
 * for the model and is what a reader sees on the atom.
 *
 * YAML front matter is skipped: a `---` on the first line opens it and the next
 * `---` closes it. An unterminated block is left alone, so a malformed doc falls
 * back to its filename. Setext headings are not recognised and also fall back.
 */
export function documentTitleFromMarkdown(
  markdown: string,
  path: string
): string {
  const lines = markdown.split('\n');
  let start = 0;

  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((line, n) => n > 0 && line.trim() === '---');
    // Unterminated front matter is not front matter - fall through and let the
    // loop below stop on it, rather than reading the whole file as metadata.
    if (close !== -1) start = close + 1;
  }

  for (let i = start; i < lines.length; i++) {
    const h1 = lines[i].match(/^#\s+(.+)$/);
    if (h1) return h1[1].trim();
    // Stop at the first line of real content: an H1 further down belongs to a
    // section, not the document.
    if (lines[i].trim()) break;
  }

  return path.split('/').pop() ?? path;
}

/**
 * The `conversationKey` shape a rules event carries into the worker:
 * `<repoFull>:rules:<path>#<n>`. `_raw` is stripped by `trimForLedger`, so this
 * is the only channel that survives (see either connector's `isRulesEvent`).
 */
const AGENT_RULES_CONVERSATION_KEY = /^(.+?):rules:(.+)#(\d+)$/;

/**
 * Is this event the agent-rules arm? The two-channel read (`_raw` at dispatch,
 * `conversationKey` in the worker), in one place.
 *
 * Shared because GitHub and GitLab would otherwise each carry a copy, and
 * `connector-ingestion.service` also asks it to decide whether a candidate may
 * auto-insert without a human. A governance decision must not disagree with the
 * prompt-selection decision about what arm an event is on.
 *
 * Structurally typed rather than taking `SourceEvent`, so this module keeps its
 * zero-import property.
 */
export function isAgentRulesEvent(event: {
  _raw?: unknown;
  conversationKey?: string;
}): boolean {
  const raw = event._raw as { kind?: string } | undefined;
  if (raw?.kind === 'rules') return true;
  return AGENT_RULES_CONVERSATION_KEY.test(event.conversationKey ?? '');
}
