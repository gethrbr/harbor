/**
 * A Claude memory folder's cleanup: each note's topic from its kind, project
 * notes over a month old, and notes MEMORY.md never lists.
 */
import { buildFindings } from '@/knowledge/build';
import {
  FINDING_KINDS,
  type Finding,
  findingListSchema,
  type KnowledgeItem,
  type KnowledgeSnapshot,
  type MemoryType,
} from '@/knowledge/contract';
import { topicsFor } from '@/knowledge/topics';

import { fixtureSnapshot, withFiles } from './helpers';

const FOLDER = '/Users/dev/.claude/projects/-Users-dev-app/memory';
const TAKEN_AT = '2026-12-07T12:00:00.000Z';

function daysAgo(days: number): string {
  return new Date(
    Date.parse(TAKEN_AT) - days * 24 * 60 * 60 * 1000
  ).toISOString();
}

function note(
  file: string,
  text: string,
  memoryType: MemoryType | undefined,
  indexed: boolean,
  writtenAt: string
): KnowledgeItem {
  const path = `${FOLDER}/${file}`;
  return {
    id: `note-${file}`,
    text,
    source: { kind: 'claude-memory', path, line: 1 },
    repoId: null,
    loadedBy: ['claude'],
    heading: null,
    writtenAt,
    ...(memoryType === undefined ? {} : { memoryType }),
    indexed,
  };
}

const INDEX =
  '# Memory\n- [Never stash](stash.md) - use git show\n- [Deploy paused](deploy.md) - until Monday\n- [Roles](roles.md)\n';

function snapshot(items: KnowledgeItem[], index = INDEX): KnowledgeSnapshot {
  const base = fixtureSnapshot('solo');
  return withFiles(
    { ...base, takenAt: TAKEN_AT, items, broken: [], stale: [], context: [] },
    {
      [`${FOLDER}/MEMORY.md`]: index,
      ...Object.fromEntries(items.map((i) => [i.source.path, `# ${i.text}\n`])),
    }
  );
}

const NOTES = [
  note('stash.md', 'Never git stash', 'feedback', true, daysAgo(90)),
  note('deploy.md', 'The deploy is paused', 'project', true, daysAgo(45)),
  note('launch.md', 'Launch is on the 12th', 'project', false, daysAgo(40)),
  note('sprint.md', 'Sprint ends Friday', 'project', true, daysAgo(3)),
  note('roles.md', 'They lead the backend', 'user', true, daysAgo(200)),
  note('docs.md', 'Docs live in Notion', 'reference', false, daysAgo(5)),
  note('loose.md', 'A note with no kind', undefined, false, daysAgo(60)),
];

async function build(snap: KnowledgeSnapshot): Promise<Finding[]> {
  const { findings } = await buildFindings(snap, {
    embed: async () => null,
    judge: null,
    usage: new Map(),
    kinds: FINDING_KINDS,
  });
  return findingListSchema.parse(findings);
}

const files = (finding: Finding | undefined): string[] =>
  (finding?.evidence ?? []).map((e) => (e.path ?? '').slice(FOLDER.length + 1));

describe('memory notes by kind', () => {
  it("takes a note's topic from its kind, and leaves a note without one to the usual rules", () => {
    const topics = topicsFor(snapshot(NOTES), []);
    const topicOf = (file: string): string | undefined =>
      topics.get(NOTES.find((n) => n.source.path.endsWith(`/${file}`))!.id);
    expect(topicOf('stash.md')).toBe('Corrections');
    expect(topicOf('deploy.md')).toBe('Project notes');
    expect(topicOf('docs.md')).toBe('References');
    expect(topicOf('roles.md')).toBe('About you');
    expect(topicOf('loose.md')).toBe('Other');
  });
});

describe('memory-old', () => {
  it('lists only project notes over 30 days old, one card per folder', async () => {
    const old = (await build(snapshot(NOTES))).filter(
      (f) => f.kind === 'memory-old'
    );
    expect(old).toHaveLength(1);
    expect(files(old[0])).toEqual(['deploy.md', 'launch.md']);
    expect(old[0]!.short).toBe('2 project notes may be out of date');
    expect(old[0]!.question).toBe(
      '2 of 3 project notes Claude wrote are over 30 days old. Are they still true?'
    );
    expect(old[0]!.evidence.map((e) => e.note)).toEqual([
      'Written 45 days ago',
      'Written 40 days ago',
    ]);
  });

  it('deletes the notes and drops the index rows that point only to them, suggesting neither', async () => {
    const old = (await build(snapshot(NOTES))).find(
      (f) => f.kind === 'memory-old'
    );
    const remove = old?.options.find((o) => o.id === 'delete-old');
    expect(old?.options.some((o) => o.suggested)).toBe(false);
    expect(remove?.changes).toEqual([
      { type: 'file-delete', path: `${FOLDER}/deploy.md` },
      { type: 'file-delete', path: `${FOLDER}/launch.md` },
      {
        type: 'file-edit',
        path: `${FOLDER}/MEMORY.md`,
        before: INDEX,
        after:
          '# Memory\n- [Never stash](stash.md) - use git show\n- [Roles](roles.md)\n',
      },
    ]);
  });

  it('finds nothing when every project note is recent, or has no date', async () => {
    const fresh = NOTES.map((n) =>
      n.memoryType === 'project' ? { ...n, writtenAt: daysAgo(10) } : n
    );
    expect(
      (await build(snapshot(fresh))).filter((f) => f.kind === 'memory-old')
    ).toEqual([]);
    const undated = NOTES.map((n) =>
      n.memoryType === 'project' ? { ...n, writtenAt: null } : n
    );
    expect(
      (await build(snapshot(undated))).filter((f) => f.kind === 'memory-old')
    ).toEqual([]);
  });
});

describe('memory-unlisted', () => {
  it('lists the notes MEMORY.md never reaches, leaving old project notes to their own card', async () => {
    const unlisted = (await build(snapshot(NOTES))).filter(
      (f) => f.kind === 'memory-unlisted'
    );
    expect(unlisted).toHaveLength(1);
    expect(files(unlisted[0])).toEqual(['docs.md', 'loose.md']);
    expect(unlisted[0]!.short).toBe("2 notes Claude can't find");
  });

  it('suggests adding a row for each to the end of MEMORY.md', async () => {
    const card = (await build(snapshot(NOTES))).find(
      (f) => f.kind === 'memory-unlisted'
    );
    const add = card?.options.find((o) => o.id === 'add-to-index');
    expect(add?.suggested).toBe(true);
    expect(add?.changes).toEqual([
      {
        type: 'file-edit',
        path: `${FOLDER}/MEMORY.md`,
        before: INDEX,
        after: `${INDEX}- [Docs live in Notion](docs.md)\n- [A note with no kind](loose.md)\n`,
      },
    ]);
    expect(card?.options.map((o) => o.id)).toEqual([
      'add-to-index',
      'delete-unlisted',
      'keep',
    ]);
  });

  it('does not offer to add rows past the 200 lines Claude Code loads, and suggests deleting instead', async () => {
    const long = `${Array.from({ length: 199 }, (_, at) => `- line ${at}`).join('\n')}\n`;
    const card = (await build(snapshot(NOTES, long))).find(
      (f) => f.kind === 'memory-unlisted'
    );
    expect(card?.options.map((o) => o.id)).toEqual(['delete-unlisted', 'keep']);
    expect(card?.options[0]?.suggested).toBe(true);
  });

  it('does not offer to add rows past the 25,000 characters Claude Code loads', async () => {
    const wide = `${Array.from({ length: 100 }, (_, at) => `- row ${at} ${'x'.repeat(245)}`).join('\n')}\n`;
    const card = (await build(snapshot(NOTES, wide))).find(
      (f) => f.kind === 'memory-unlisted'
    );
    expect(card?.options.map((o) => o.id)).toEqual(['delete-unlisted', 'keep']);
  });

  it('says nothing about items that are not Claude memory notes', async () => {
    const snap = fixtureSnapshot('multi');
    const kinds = (await build({ ...snap, takenAt: TAKEN_AT })).map(
      (f) => f.kind
    );
    expect(kinds).not.toContain('memory-old');
    expect(kinds).not.toContain('memory-unlisted');
  });
});
