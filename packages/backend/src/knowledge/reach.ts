/**
 * Knowledge an agent never reads, or reads only part of.
 *
 * `missed`: an AGENTS.md whose rules Claude Code never reaches, because no
 * CLAUDE.md beside it imports it. The fix adds `@AGENTS.md` as the first line
 * of that CLAUDE.md, or makes a CLAUDE.md with just that line.
 *
 * `cut`: a file an agent loads only up to a limit, with the rules past it:
 * Codex's AGENTS.md budget, Claude Code's MEMORY.md limit, and the skills
 * Claude Code lists by name only. Each card opens the file; nothing is
 * trimmed for the person.
 */
import type {
  AgentId,
  Change,
  Finding,
  FindingEvidence,
  FindingOption,
  KnowledgeItem,
  KnowledgeSnapshot,
  SkillUse,
} from './contract';
import { settingsFileOf } from './skills';
import { fileName, findingId } from './text';

/** What the checks here read; a subset of the full check context. */
export interface ReachContext {
  snapshot: KnowledgeSnapshot;
  /** Full file text by path, when the scanner sent it. */
  files: Map<string, string>;
  /** Who reads each rule in some copy, by item id (`copyReaders`): absent, only the item's own readers. */
  copyReaders?: Map<string, Set<AgentId>>;
}

const NONE: Change[] = [{ type: 'none' }];

const leave = (detail = 'Change nothing.'): FindingOption => ({
  id: 'keep',
  label: 'Leave it',
  detail,
  suggested: false,
  changes: NONE,
});

function openOption(path: string, detail: string): FindingOption {
  return {
    id: 'open',
    label: `Open ${fileName(path)}`,
    detail,
    suggested: true,
    changes: NONE,
    open: path,
  };
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function dirOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at <= 0 ? '/' : path.slice(0, at);
}

/** "myhealth's AGENTS.md", or "myhealth's web/AGENTS.md" for one in a folder. */
function placeName(
  snapshot: KnowledgeSnapshot,
  repoId: string | null,
  path: string
): string {
  const repo = snapshot.repos.find((r) => r.id === repoId);
  if (!repo) return fileName(path);
  const rel = path.startsWith(`${repo.path}/`)
    ? path.slice(repo.path.length + 1)
    : fileName(path);
  return `${repo.name}'s ${rel}`;
}

function evidenceOf(
  item: KnowledgeItem,
  extra: Partial<FindingEvidence> = {}
): FindingEvidence {
  return {
    text: item.text,
    path: item.source.path,
    line: item.source.line,
    loadedBy: item.loadedBy,
    ...extra,
  };
}

/** The rules of each file, by path, in line order. */
function itemsByPath(
  items: readonly KnowledgeItem[]
): Map<string, KnowledgeItem[]> {
  const byPath = new Map<string, KnowledgeItem[]>();
  for (const item of items) {
    const list = byPath.get(item.source.path) ?? [];
    list.push(item);
    byPath.set(item.source.path, list);
  }
  for (const list of byPath.values()) {
    list.sort((a, b) => (a.source.line ?? 0) - (b.source.line ?? 0));
  }
  return byPath;
}

// ===== missed: Claude never reads this AGENTS.md =====

/** The line Claude Code reads as "load AGENTS.md here" (code.claude.com/docs/en/memory.md, "Import additional files"). */
export const AGENTS_IMPORT = '@AGENTS.md';

/** The first line is the import, so Claude reads AGENTS.md before the rest of CLAUDE.md. */
export function withAgentsImport(text: string): string {
  if (text.length === 0) return `${AGENTS_IMPORT}\n`;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return `${AGENTS_IMPORT}${eol}${text}`;
}

/**
 * An AGENTS.md in a repo with rules Claude Code never reads. Claude Code
 * reads an AGENTS.md by itself only where no CLAUDE.md, its .claude folder
 * copy or CLAUDE.local.md is in its folder or above; past one, only through
 * an `@AGENTS.md` import or a link (code.claude.com/docs/en/memory.md,
 * checked by hand on Claude Code 2.1.337, modelled in the CLI's `loads.ts`).
 * The scanner puts Claude in `loadedBy` in all those cases, so a rule
 * without Claude there is one Claude misses.
 */
export function missedFindings(ctx: ReachContext): Finding[] {
  const { snapshot } = ctx;
  if (!snapshot.agents.includes('claude')) return [];
  const skipped = new Set((snapshot.skipped ?? []).map((s) => s.path));
  const findings: Finding[] = [];
  const byPath = itemsByPath(
    snapshot.items.filter(
      (i) =>
        i.source.kind === 'agents-md' &&
        i.repoId !== null &&
        fileName(i.source.path) === 'AGENTS.md'
    )
  );
  for (const [agentsPath, all] of byPath) {
    if (all.some((r) => r.loadedBy.includes('claude'))) continue;
    // A rule Claude Code reads in another copy (its CLAUDE.md says it too,
    // as after Send) is not one it misses.
    const rules = all.filter(
      (r) => !(ctx.copyReaders?.get(r.id)?.has('claude') ?? false)
    );
    if (rules.length === 0) continue;
    const claudePath = `${dirOf(agentsPath)}/CLAUDE.md`;
    // A CLAUDE.md the scan could not read cannot be edited safely.
    if (skipped.has(claudePath)) continue;
    const current = ctx.files.get(claudePath);
    const change: Change =
      current === undefined
        ? { type: 'file-create', path: claudePath, text: withAgentsImport('') }
        : {
            type: 'file-edit',
            path: claudePath,
            before: current,
            after: withAgentsImport(current),
          };
    const repoId = rules[0]!.repoId;
    const where = placeName(snapshot, repoId, agentsPath);
    const n = rules.length;
    const them = n === 1 ? 'it' : 'them';
    findings.push({
      id: findingId('missed', [agentsPath]),
      kind: 'missed',
      repoId,
      short: `Claude Code never reads the ${plural(n, 'rule')} in ${where}`,
      question:
        current === undefined
          ? `Claude Code skips an AGENTS.md when a CLAUDE file is in its folder or one above, as here. Make a CLAUDE.md beside it that brings in AGENTS.md, so Claude follows the ${plural(n, 'rule')} too?`
          : `Claude Code reads the CLAUDE.md beside it, which does not bring in AGENTS.md. Add ${AGENTS_IMPORT} as its first line, so Claude follows ${n === 1 ? 'this rule' : `these ${n} rules`} too?`,
      why: `Your other agents follow ${them}, but Claude Code never sees ${them}, so it can work against rules the others keep.`,
      evidence: rules.map((r) => evidenceOf(r)),
      proof: null,
      thinker: null,
      options: [
        {
          id: 'import',
          label: 'Make Claude read AGENTS.md',
          detail:
            current === undefined
              ? `Makes a CLAUDE.md with one line that points Claude to AGENTS.md. AGENTS.md stays as it is.`
              : 'Adds one line at the top of CLAUDE.md that points Claude to AGENTS.md. Nothing else changes.',
          suggested: true,
          changes: [change],
        },
        leave(),
      ],
      status: 'open',
    });
  }
  return findings;
}

// ===== cut: an agent reads only part of it =====

/** "32 KiB", "48.8 KiB". */
function kib(bytes: number): string {
  const value = Math.round((bytes / 1024) * 10) / 10;
  return `${String(value)} KiB`;
}

/** Each line's first and last byte in the file, by line number (1-based). */
function lineBytes(text: string): { start: number; end: number }[] {
  const lines = text.split('\n');
  const spans: { start: number; end: number }[] = [];
  let at = 0;
  for (const [index, line] of lines.entries()) {
    const size = Buffer.byteLength(line, 'utf8');
    spans.push({ start: at, end: at + size });
    at += size + (index < lines.length - 1 ? 1 : 0);
  }
  return spans;
}

/** Whether Codex reads this AGENTS.md: now, or when it works in that folder. */
function codexReads(rules: readonly KnowledgeItem[]): boolean {
  return rules.some(
    (r) =>
      r.loadedBy.includes('codex') || (r.onlyInFolder ?? []).includes('codex')
  );
}

/**
 * Codex reads the AGENTS.md files from the repo root down to the working
 * folder, and stops at `project_doc_max_bytes` bytes for all of them
 * together (32768 by default), cutting the file it is in. Source:
 * `read_agents_md` in codex-rs/core/src/agents_md.rs
 * (https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs)
 * and `project_doc_max_bytes = 32768` in codex-rs/config/defaults.toml;
 * measured with Codex CLI 0.172.0 (`codex debug prompt-input`). A file that
 * is only whitespace takes none of the budget.
 */
function codexCutFindings(ctx: ReachContext): Finding[] {
  const { snapshot } = ctx;
  const max = snapshot.codexDocMaxBytes;
  if (max === undefined || max === 0 || !snapshot.agents.includes('codex'))
    return [];
  const byPath = itemsByPath(
    snapshot.items.filter((i) => i.source.kind === 'agents-md' && i.repoId)
  );
  const codexFiles = [...byPath].filter(([, rules]) => codexReads(rules));
  const findings: Finding[] = [];
  for (const [path, rules] of codexFiles) {
    const text = ctx.files.get(path);
    if (text === undefined) continue;
    const repoId = rules[0]!.repoId;
    const repo = snapshot.repos.find((r) => r.id === repoId);
    if (!repo) continue;
    // The files Codex reads before this one: those in the folders above it, up to the repo root.
    const dir = dirOf(path);
    const before = codexFiles
      .filter(([other, otherRules]) => {
        if (other === path || otherRules[0]!.repoId !== repoId) return false;
        const otherDir = dirOf(other);
        return (
          (otherDir === repo.path || otherDir.startsWith(`${repo.path}/`)) &&
          dir.startsWith(`${otherDir}/`)
        );
      })
      .reduce((sum, [other]) => {
        const otherText = ctx.files.get(other) ?? '';
        return otherText.trim() === ''
          ? sum
          : sum + Buffer.byteLength(otherText, 'utf8');
      }, 0);
    const room = Math.max(0, max - before);
    const size = Buffer.byteLength(text, 'utf8');
    if (size <= room) continue;
    const spans = lineBytes(text);
    const past: FindingEvidence[] = [];
    const cap = kib(max);
    const name = fileName(path);
    const note =
      before === 0
        ? `Codex reads only the first ${cap} of ${name}; this rule is past it`
        : `Codex reads only ${cap} of AGENTS.md text from the project root down; this rule is past it`;
    for (const rule of rules) {
      const last = rule.source.endLine ?? rule.source.line;
      if (last === null) continue;
      const span = spans[last - 1];
      if (!span || span.end <= room) continue;
      const first = spans[(rule.source.line ?? last) - 1];
      past.push(
        evidenceOf(rule, {
          bad: true,
          note:
            first && first.start < room
              ? `Codex reads only the first ${cap}; this rule is cut off partway`
              : note,
        })
      );
    }
    if (past.length === 0) continue;
    const where = placeName(snapshot, repoId, path);
    const n = past.length;
    findings.push({
      id: findingId('cut', ['codex', path]),
      kind: 'cut',
      repoId,
      short: `Codex never reads the last ${plural(n, 'rule')} in ${where}`,
      question:
        before === 0
          ? `${capitalised(where)} is ${kib(size)}, and Codex reads only the first ${cap}. Shorten it so every rule fits?`
          : `Codex reads only ${cap} of AGENTS.md text from the project root down, and the files above ${where} use ${kib(before)} of it. Shorten them so every rule fits?`,
      why: `Codex stops reading project rules at ${cap} (its project_doc_max_bytes setting), so it never sees what comes after.`,
      evidence: past,
      proof: `${plural(n, 'rule')} past byte ${String(room)} of ${name}.`,
      thinker: null,
      options: [
        openOption(
          path,
          'Shorten it by hand, or move rules for one folder into an AGENTS.md there. Raising project_doc_max_bytes in your Codex config.toml also works.'
        ),
        leave(),
      ],
      status: 'open',
    });
  }
  return findings;
}

function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Claude Code loads MEMORY.md up to 200 lines or 25,000 characters,
 * whichever comes first: the docs say "the first 200 lines or 25KB of
 * MEMORY.md" (https://code.claude.com/docs/en/memory.md, "How it works"),
 * and Claude Code 2.1.337 holds `MEMORY.md`, 200 and 25000 together and
 * trims the text, keeps 200 lines, then cuts back to the last line break
 * before character 25,000.
 */
export const MEMORY_INDEX_LINES = 200;
export const MEMORY_INDEX_CHARS = 25_000;

/** The line numbers (1-based, in the file) Claude Code drops from a MEMORY.md, and why. */
export function memoryIndexCut(
  text: string
): { from: number; by: 'lines' | 'chars' } | null {
  const trimmed = text.trim();
  // Lines the trim took off the top: the file's line numbers start above the loaded text.
  const lead = text.slice(0, text.indexOf(trimmed)).split('\n').length - 1;
  const lines = trimmed.split('\n');
  const loaded = lines.slice(0, MEMORY_INDEX_LINES).join('\n');
  if (loaded.length > MEMORY_INDEX_CHARS) {
    const end = loaded.lastIndexOf('\n', MEMORY_INDEX_CHARS);
    // A first line past the limit is cut partway; every line after it is dropped.
    const whole = end > 0 ? loaded.slice(0, end).split('\n').length : 1;
    return { from: lead + whole + 1, by: 'chars' };
  }
  if (lines.length <= MEMORY_INDEX_LINES) return null;
  return { from: lead + MEMORY_INDEX_LINES + 1, by: 'lines' };
}

function memoryCutFindings(ctx: ReachContext): Finding[] {
  const { snapshot } = ctx;
  if (!snapshot.agents.includes('claude')) return [];
  const findings: Finding[] = [];
  for (const [path, text] of ctx.files) {
    if (!/\/\.claude\/projects\/[^/]+\/memory\/MEMORY\.md$/.test(path))
      continue;
    const cut = memoryIndexCut(text);
    if (cut === null) continue;
    const lines = text.split('\n');
    const limit =
      cut.by === 'lines'
        ? `the first ${String(MEMORY_INDEX_LINES)} lines`
        : `the first ${MEMORY_INDEX_CHARS.toLocaleString('en-US')} characters`;
    const past: FindingEvidence[] = [];
    lines.forEach((line, index) => {
      const number = index + 1;
      if (number < cut.from || line.trim() === '') return;
      past.push({
        text: line.trim().slice(0, 300),
        path,
        line: number,
        loadedBy: ['claude'],
        note: `Claude Code loads only ${limit} of MEMORY.md; this line is past it`,
        bad: true,
      });
    });
    if (past.length === 0) continue;
    const repoId =
      snapshot.items.find((i) => i.source.path.startsWith(`${dirOf(path)}/`))
        ?.repoId ?? null;
    const repo = snapshot.repos.find((r) => r.id === repoId);
    const n = past.length;
    findings.push({
      id: findingId('cut', ['claude-memory', path]),
      kind: 'cut',
      repoId,
      short: `Claude never sees the last ${plural(n, 'line')} of its memory index${repo ? ` for ${repo.name}` : ''}`,
      question: `MEMORY.md is ${plural(text.trim().split('\n').length, 'line')}, and Claude Code loads only ${limit}. Shorten it so every line loads?`,
      why: 'Claude Code drops what is past that point, so the notes listed there are never offered to Claude.',
      evidence: past,
      proof: null,
      thinker: null,
      options: [
        openOption(
          path,
          'Keep one short line per note, and merge or drop old ones. The notes themselves stay.'
        ),
        leave(),
      ],
      status: 'open',
    });
  }
  return findings;
}

/**
 * Claude Code's skill list fits in 1% of the context window, every name
 * always listed; when it overflows, descriptions go first from the skills
 * used least (https://code.claude.com/docs/en/skills.md, "Skill
 * descriptions are cut short"). The scanner marks each skill it fitted to
 * its name alone (`descriptionCut`).
 */
function skillCutFindings(ctx: ReachContext): Finding[] {
  const { snapshot } = ctx;
  const seen = new Set<string>();
  const cut: SkillUse[] = [];
  for (const skill of snapshot.skills ?? []) {
    if (skill.agent !== 'claude' || skill.descriptionCut !== true) continue;
    if (seen.has(skill.path)) continue;
    seen.add(skill.path);
    cut.push(skill);
  }
  if (cut.length === 0) return [];
  // The person's own Claude Code settings, where the list's room is set.
  const settings =
    (snapshot.skills ?? [])
      .filter((s) => s.agent === 'claude' && s.source === 'user')
      .map(settingsFileOf)
      .find((p): p is string => p !== null) ?? null;
  if (settings === null) return [];
  const n = cut.length;
  const repoName = new Map(snapshot.repos.map((r) => [r.id, r.name]));
  return [
    {
      id: findingId('cut', ['skills', ...cut.map((s) => s.path)]),
      kind: 'cut',
      repoId: null,
      short: `Claude Code lists ${plural(n, 'skill')} by name only`,
      question: `Your skill list is longer than the room Claude Code gives it, so ${n === 1 ? 'one skill is' : `${n} skills are`} listed without ${n === 1 ? 'its description' : 'their descriptions'}. Give the list more room?`,
      why: 'Without a description, Claude rarely picks a skill for a message. Claude Code drops the descriptions of the skills you use least first.',
      evidence: cut.map((s) => ({
        text: s.name,
        path: s.path,
        line: null,
        loadedBy: ['claude'],
        note:
          s.source === 'project' && s.repoId !== null
            ? `In ${repoName.get(s.repoId) ?? s.repoId}. Listed by name only`
            : 'Listed by name only',
        bad: true,
      })),
      proof: null,
      thinker: null,
      options: [
        openOption(
          settings,
          'Add "skillListingBudgetFraction": 0.02 to give the list twice the room, or turn off skills you do not use.'
        ),
        leave(),
      ],
      status: 'open',
    },
  ];
}

export function cutFindings(ctx: ReachContext): Finding[] {
  return [
    ...codexCutFindings(ctx),
    ...memoryCutFindings(ctx),
    ...skillCutFindings(ctx),
  ];
}
