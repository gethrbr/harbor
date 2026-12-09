/**
 * The "Only some agents get it" card writes real files (decided 2026-12-09):
 * each rule goes into the file every agent that misses it reads, made when
 * it is not there; Cursor and Copilot, which keep no file for every
 * project, get it from Harbor. A file Harbor cannot write sends the whole
 * card to Harbor, as before.
 */
import type {
  AgentId,
  KnowledgeItem,
  KnowledgeSnapshot,
} from '@/knowledge/contract';
import { shareGive } from '@/knowledge/share-give';
import { fileItemId } from '@/knowledge/writes';

import { fixtureSnapshot } from './helpers';

const ROOT = '/Users/dev/code/docs';
const CLAUDE = `${ROOT}/CLAUDE.md`;
const AGENTS = `${ROOT}/AGENTS.md`;
const GEMINI = `${ROOT}/GEMINI.md`;
const HOME_CLAUDE = '/Users/dev/.claude/CLAUDE.md';
const HOME_CODEX = '/Users/dev/.codex/AGENTS.md';
const HOME_GEMINI = '/Users/dev/.gemini/GEMINI.md';
const HOME_OPENCODE = '/Users/dev/.config/opencode/AGENTS.md';
const ALL: AgentId[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'gemini',
  'opencode',
];

const item = (
  path: string,
  text: string,
  line: number,
  loadedBy: AgentId[],
  repoId: string | null,
  kind: KnowledgeItem['source']['kind']
): KnowledgeItem => ({
  id: fileItemId(path, text),
  text,
  source: { kind, path, line },
  repoId,
  loadedBy,
  heading: null,
  writtenAt: null,
});

const english = item(
  HOME_CLAUDE,
  'Answer in English.',
  1,
  ['claude'],
  null,
  'global-claude-md'
);
const pnpm = item(CLAUDE, 'Use pnpm.', 2, ['claude'], 'docs', 'claude-md');
const small = item(
  AGENTS,
  'Keep PRs small.',
  2,
  ['codex', 'cursor', 'copilot', 'opencode'],
  'docs',
  'agents-md'
);

function snapshot(
  files: Record<string, string>,
  giveFiles = true
): KnowledgeSnapshot {
  const base = fixtureSnapshot('multi');
  const inDocs = (agent: AgentId): string =>
    agent === 'claude' ? CLAUDE : agent === 'gemini' ? GEMINI : AGENTS;
  return {
    ...base,
    agents: ALL,
    items: [
      ...base.items.filter((i) => i.repoId !== 'docs' && i.repoId !== null),
      english,
      pnpm,
      small,
    ],
    files: Object.entries(files).map(([path, text]) => ({ path, text })),
    ...(giveFiles
      ? {
          giveFiles: [
            ...ALL.map((agent) => ({
              agent,
              repoId: 'docs',
              path: inDocs(agent),
            })),
            { agent: 'claude' as const, repoId: null, path: HOME_CLAUDE },
            { agent: 'codex' as const, repoId: null, path: HOME_CODEX },
            { agent: 'gemini' as const, repoId: null, path: HOME_GEMINI },
            { agent: 'opencode' as const, repoId: null, path: HOME_OPENCODE },
          ],
        }
      : { giveFiles: [] }),
  };
}

const FILES = {
  [HOME_CLAUDE]: 'Answer in English.\n',
  [CLAUDE]: '# Docs\n- Use pnpm.\n',
  [AGENTS]: '# Docs\n- Keep PRs small.\n',
};

const filesOf = (snap: KnowledgeSnapshot): Map<string, string> =>
  new Map((snap.files ?? []).map((f) => [f.path, f.text]));

describe('shareGive: what the share card writes', () => {
  it('writes a rule for every project into the files Codex, Gemini CLI and OpenCode read, and gives it to Cursor and Copilot through Harbor', () => {
    const snap = snapshot(FILES);
    const given = shareGive(snap, filesOf(snap), [english]);
    expect(given?.changes).toEqual([
      { type: 'file-create', path: HOME_CODEX, text: '- Answer in English.\n' },
      {
        type: 'file-create',
        path: HOME_GEMINI,
        text: '- Answer in English.\n',
      },
      {
        type: 'file-create',
        path: HOME_OPENCODE,
        text: '- Answer in English.\n',
      },
      { type: 'harbor-rule', text: 'Answer in English.', repoId: null },
    ]);
    expect(given?.files).toEqual(['AGENTS.md', 'GEMINI.md']);
    expect(given?.fromHarbor).toEqual(['cursor', 'copilot']);
  });

  it('adds a project rule to the AGENTS.md every other agent reads, and makes GEMINI.md, with nothing for Harbor', () => {
    const snap = snapshot(FILES);
    const given = shareGive(snap, filesOf(snap), [pnpm]);
    expect(given?.changes).toEqual([
      {
        type: 'file-edit',
        path: AGENTS,
        before: '# Docs\n- Keep PRs small.\n',
        after: '# Docs\n- Keep PRs small.\n- Use pnpm.\n',
      },
      { type: 'file-create', path: GEMINI, text: '- Use pnpm.\n' },
    ]);
    expect(given?.fromHarbor).toEqual([]);
  });

  it('writes only for the agents the card says miss the rule', () => {
    const snap = snapshot(FILES);
    const given = shareGive(snap, filesOf(snap), [pnpm], () => ['gemini']);
    expect(given?.changes).toEqual([
      { type: 'file-create', path: GEMINI, text: '- Use pnpm.\n' },
    ]);
  });

  it('gives Claude Code a CLAUDE.md where it has none', () => {
    const snap = snapshot({ [AGENTS]: FILES[AGENTS] });
    snap.items = snap.items.filter((i) => i.id !== pnpm.id);
    const given = shareGive(snap, filesOf(snap), [small], () => ['claude']);
    expect(given?.changes).toEqual([
      { type: 'file-create', path: CLAUDE, text: '- Keep PRs small.\n' },
    ]);
  });

  it('is null when a file the rules go into has no text from the scan, so the card sends them to Harbor', () => {
    const snap = snapshot({
      [HOME_CLAUDE]: FILES[HOME_CLAUDE],
      [CLAUDE]: FILES[CLAUDE],
    });
    // AGENTS.md is read (it holds a rule) but its text is missing.
    expect(shareGive(snap, filesOf(snap), [pnpm])).toBeNull();
  });

  it('sends a rule every agent keeps no file for to Harbor alone', () => {
    const snap = snapshot(FILES, false);
    const given = shareGive(snap, filesOf(snap), [english]);
    expect(given?.changes).toEqual([
      { type: 'harbor-rule', text: 'Answer in English.', repoId: null },
    ]);
    expect(given?.files).toEqual([]);
  });
});
