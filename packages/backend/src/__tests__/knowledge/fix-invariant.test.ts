/**
 * A fix never makes more to fix: after any option's changes are written and
 * the Mac is scanned again, no new finding appears. Most of all, "Send them
 * to every agent" must not turn into "Written twice" for the copies it made
 * (the release sample, 2026-12-09: To fix went from 12 to 82 after Send).
 *
 * The rescan here reads files the way the scanner does: each line of a rules
 * file is one rule, read by the agents that read that file.
 */
import { asksSomething, buildFindings } from '@/knowledge/build';
import {
  type AgentId,
  type Change,
  FINDING_KINDS,
  type Finding,
  type KnowledgeItem,
  type KnowledgeSnapshot,
} from '@/knowledge/contract';
import type { Embed } from '@/knowledge/similarity';

const noVectors: Embed = async () => null;

const AGENTS: AgentId[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'gemini',
  'opencode',
];
const HOME = '/Users/dev';
const REPO = `${HOME}/code/shop`;

interface FileSpec {
  path: string;
  kind: KnowledgeItem['source']['kind'];
  repoId: string | null;
}

const FILES: FileSpec[] = [
  { path: `${REPO}/CLAUDE.md`, kind: 'claude-md', repoId: 'shop' },
  { path: `${REPO}/AGENTS.md`, kind: 'agents-md', repoId: 'shop' },
  { path: `${REPO}/GEMINI.md`, kind: 'gemini-md', repoId: 'shop' },
  {
    path: `${REPO}/.cursor/rules/style.mdc`,
    kind: 'cursor-rule',
    repoId: 'shop',
  },
  { path: `${HOME}/.claude/CLAUDE.md`, kind: 'global-claude-md', repoId: null },
  { path: `${HOME}/.codex/AGENTS.md`, kind: 'global-agents-md', repoId: null },
  { path: `${HOME}/.gemini/GEMINI.md`, kind: 'gemini-md', repoId: null },
  {
    path: `${HOME}/.config/opencode/AGENTS.md`,
    kind: 'agents-md',
    repoId: null,
  },
];

/** Who reads a file, as the scanner decides it (`loads.ts`). */
function readersOf(
  spec: FileSpec,
  present: ReadonlySet<string>,
  imported: boolean
): AgentId[] {
  const name = spec.path.slice(spec.path.lastIndexOf('/') + 1);
  if (spec.repoId === null) {
    if (spec.path.includes('/.claude/')) return ['claude'];
    if (spec.path.includes('/.codex/')) return ['codex'];
    if (spec.path.includes('/.gemini/')) return ['gemini'];
    return ['opencode'];
  }
  if (spec.kind === 'cursor-rule') return ['cursor'];
  if (name === 'GEMINI.md') return ['gemini'];
  if (name === 'AGENTS.md') {
    const readers: AgentId[] = ['codex', 'cursor', 'copilot', 'opencode'];
    // Claude Code reads it through CLAUDE.md's `@AGENTS.md` line.
    return imported ? ['claude', ...readers] : readers;
  }
  // OpenCode reads CLAUDE.md only where there is no AGENTS.md.
  return present.has(`${REPO}/AGENTS.md`)
    ? ['claude', 'cursor']
    : ['claude', 'cursor', 'opencode'];
}

/** A snapshot of these files' text, one rule per line that is not a heading. */
function scan(files: ReadonlyMap<string, string>): KnowledgeSnapshot {
  const present = new Set(files.keys());
  const imported = (files.get(`${REPO}/CLAUDE.md`) ?? '')
    .split('\n')
    .includes('@AGENTS.md');
  const items: KnowledgeItem[] = [];
  for (const spec of FILES) {
    const text = files.get(spec.path);
    if (text === undefined) continue;
    const loadedBy = readersOf(spec, present, imported);
    text.split('\n').forEach((line, index) => {
      const rule = line.replace(/^[-*]\s+/, '').trim();
      if (rule === '' || rule.startsWith('#') || rule.startsWith('@')) return;
      items.push({
        id: `${spec.path}:${index + 1}`,
        text: rule,
        source: { kind: spec.kind, path: spec.path, line: index + 1 },
        repoId: spec.repoId,
        loadedBy,
        heading: null,
        writtenAt: null,
      });
    });
  }
  // Harbor's own rules, which reach every agent: one per line under `harbor:<repo>`.
  for (const [key, text] of files) {
    if (!key.startsWith('harbor:')) continue;
    const repoId = key.slice('harbor:'.length) || null;
    text.split('\n').forEach((rule, index) => {
      if (rule === '') return;
      items.push({
        id: `${key}:${index + 1}`,
        text: rule,
        source: {
          kind: 'harbor',
          path: `harbor:${repoId ?? 'all'}-${index + 1}`,
          line: null,
        },
        repoId,
        loadedBy: AGENTS,
        heading: null,
        writtenAt: null,
      });
    });
  }
  return {
    version: 1,
    takenAt: '2026-12-09T12:00:00.000Z',
    agents: AGENTS,
    repos: [{ id: 'shop', name: 'shop', path: REPO, origin: null }],
    items,
    broken: [],
    stale: [],
    repoFacts: [],
    context: [],
    sessions: [],
    files: [...files]
      .filter(([path]) => !path.startsWith('harbor:'))
      .map(([path, text]) => ({ path, text })),
    skillSources: [],
    giveFiles: AGENTS.flatMap((agent) => {
      const repoFile =
        agent === 'claude'
          ? 'CLAUDE.md'
          : agent === 'gemini'
            ? 'GEMINI.md'
            : 'AGENTS.md';
      const home: Record<string, string | null> = {
        claude: `${HOME}/.claude/CLAUDE.md`,
        codex: `${HOME}/.codex/AGENTS.md`,
        gemini: `${HOME}/.gemini/GEMINI.md`,
        opencode: `${HOME}/.config/opencode/AGENTS.md`,
        cursor: null,
        copilot: null,
      };
      const global = home[agent];
      return [
        ...(global ? [{ agent, repoId: null, path: global }] : []),
        { agent, repoId: 'shop', path: `${REPO}/${repoFile}` },
      ];
    }),
  } as KnowledgeSnapshot;
}

/** The files after an option's changes are written. */
function written(
  files: ReadonlyMap<string, string>,
  changes: readonly Change[]
): Map<string, string> {
  const next = new Map(files);
  for (const change of changes) {
    if (change.type === 'file-edit') {
      expect(next.get(change.path)).toBe(change.before);
      next.set(change.path, change.after);
    } else if (change.type === 'file-create') {
      expect(next.has(change.path)).toBe(false);
      next.set(change.path, change.text);
    } else if (change.type === 'file-delete') {
      next.delete(change.path);
    } else if (change.type === 'harbor-rule') {
      const key = `harbor:${change.repoId ?? ''}`;
      next.set(key, `${next.get(key) ?? ''}${change.text}\n`);
    }
  }
  return next;
}

async function findingsOf(
  files: ReadonlyMap<string, string>
): Promise<Finding[]> {
  const { findings } = await buildFindings(scan(files), {
    embed: noVectors,
    judge: null,
    usage: new Map(),
    kinds: FINDING_KINDS,
  });
  // What To fix counts: a card whose only choice is to change nothing is not shown.
  return findings.filter(asksSomething);
}

/** What a finding is about: "path: rule", as a line number moves when a line is added above. */
function placesOf(finding: Finding): string[] {
  return finding.evidence.map((e) => `${e.path}: ${e.text}`);
}

/**
 * The findings in `after` that are new: not one of `before`, nor one of them
 * narrowed (the same kind in the same project, about fewer of the same
 * lines, as a "Send" card becomes when one of its rules is sent). A rule
 * already written twice stays the same finding when Send adds the copy the
 * other agents lacked.
 */
function addedBy(
  before: readonly Finding[],
  after: readonly Finding[]
): string[] {
  return after
    .filter(
      (found) =>
        !before.some(
          (old) =>
            old.id === found.id ||
            (old.kind === found.kind &&
              old.repoId === found.repoId &&
              (found.kind === 'double'
                ? placesOf(found).some((p) => placesOf(old).includes(p))
                : placesOf(found).every((p) => placesOf(old).includes(p))))
        )
    )
    .map((f) => `${f.kind}: ${f.short}`);
}

/** Each sample: the files of one Mac before any fix. */
const SAMPLES: Record<string, Record<string, string>> = {
  'rules in CLAUDE.md only': {
    [`${REPO}/CLAUDE.md`]:
      '# Shop\n\n- Use pnpm, never `npm install`.\n- Run the tests before every commit.\n',
  },
  'rules spread over every file': {
    [`${REPO}/CLAUDE.md`]: '# Shop\n\n- Use pnpm, never `npm install`.\n',
    [`${REPO}/AGENTS.md`]: '# Shop\n\n- Keep pull requests under 400 lines.\n',
    [`${REPO}/GEMINI.md`]: '# Shop\n\n- Write commit messages in English.\n',
    [`${REPO}/.cursor/rules/style.mdc`]: '- Prefer named exports.\n',
    [`${HOME}/.claude/CLAUDE.md`]: '- Answer in short paragraphs.\n',
    [`${HOME}/.codex/AGENTS.md`]: '- Ask before deleting files.\n',
  },
  'a rule written twice, and a rule Claude never reads': {
    [`${REPO}/CLAUDE.md`]:
      '# Shop\n\n- Use pnpm, never `npm install`.\n- Run the tests before every commit.\n- Use pnpm, never `npm install`.\n',
    [`${REPO}/AGENTS.md`]: '# Shop\n\n- Keep pull requests under 400 lines.\n',
    [`${HOME}/.claude/CLAUDE.md`]: '- Run the tests before every commit.\n',
  },
  'a rule only Cursor reads': {
    [`${REPO}/CLAUDE.md`]: '# Shop\n\n- Use pnpm, never `npm install`.\n',
    [`${REPO}/AGENTS.md`]: '# Shop\n\n- Use pnpm, never `npm install`.\n',
    [`${REPO}/.cursor/rules/style.mdc`]: '- Prefer named exports.\n',
  },
};

describe('a fix never makes more to fix', () => {
  for (const [name, sample] of Object.entries(SAMPLES)) {
    describe(name, () => {
      const files = new Map(Object.entries(sample));
      let before: Finding[];

      beforeAll(async () => {
        before = await findingsOf(files);
      });

      it('has something to send', () => {
        expect(before.some((f) => f.kind === 'share')).toBe(true);
      });

      it('every option of every finding adds no finding', async () => {
        for (const finding of before) {
          for (const option of finding.options) {
            const after = await findingsOf(written(files, option.changes));
            expect({
              fix: `${finding.kind} / ${option.id}`,
              added: addedBy(before, after),
            }).toEqual({ fix: `${finding.kind} / ${option.id}`, added: [] });
            expect(after.length).toBeLessThanOrEqual(before.length);
          }
        }
      });

      it('after Send on every card, every agent reads each rule, and none reads one twice more', async () => {
        let now = files;
        for (;;) {
          const found = await findingsOf(now);
          const share = found.find((f) => f.kind === 'share');
          if (!share) break;
          const send = share.options.find((o) => o.id === 'send')!;
          const next = written(now, send.changes);
          expect(addedBy(found, await findingsOf(next))).toEqual([]);
          now = next;
        }
        const after = await findingsOf(now);
        expect(
          addedBy(
            before,
            after.filter((f) => f.kind === 'double')
          )
        ).toEqual([]);
        expect(after.some((f) => f.kind === 'share')).toBe(false);
        expect(after.length).toBeLessThan(before.length);
      });
    });
  }
});
