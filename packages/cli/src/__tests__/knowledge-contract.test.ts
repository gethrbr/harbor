/**
 * The CLI's mirror of the knowledge contract matches the shared fixtures.
 *
 * Each checker below is typed by the mirror's own interface, so the compiler
 * makes it name exactly the mirror's keys, and at run time it refuses a key
 * the fixture has and the mirror lacks. A field added to the backend contract
 * and the fixtures but not here fails this test.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_IDS,
  type Change,
  type CommandEvidence,
  type DecisionBody,
  type EditAppliedResponse,
  type ContextCost,
  type ContextPart,
  type Finding,
  type FindingEvidence,
  type FindingOption,
  FINDING_KINDS,
  type ItemEditBody,
  type ItemEditResponse,
  type KnowledgeItem,
  type KnowledgeRepo,
  type KnowledgeSessions,
  type GiveFile,
  type KnowledgeSnapshot,
  type KnowledgeSummary,
  MEMORY_TYPES,
  type RepoFacts,
  SKILL_OVERRIDES,
  type SkillSourceCost,
  type SkillUse,
  type UnreadFile,
  SOURCE_KINDS,
  type UndoResponse,
} from '../knowledge/contract.js';

const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../backend/src/knowledge/__fixtures__'
);

const read = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as unknown;

/** Returns the problems found at `at`; none means it matches. */
type Check = (value: unknown, at: string) => string[];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const str: Check = (v, at) => (typeof v === 'string' ? [] : [`${at}: not a string`]);
const num: Check = (v, at) => (typeof v === 'number' ? [] : [`${at}: not a number`]);
const bool: Check = (v, at) => (typeof v === 'boolean' ? [] : [`${at}: not a boolean`]);
const nullable =
  (c: Check): Check =>
  (v, at) =>
    v === null ? [] : c(v, at);
const oneOf =
  (list: readonly unknown[]): Check =>
  (v, at) =>
    list.includes(v) ? [] : [`${at}: ${JSON.stringify(v)} is not one of ${list.join(', ')}`];
const arr =
  (c: Check): Check =>
  (v, at) =>
    Array.isArray(v) ? v.flatMap((x, i) => c(x, `${at}[${i}]`)) : [`${at}: not an array`];

/** Every key of `T` must have a check; `optional` lists the ones that may be absent. */
function obj<T>(
  spec: { [K in keyof Required<T>]: Check },
  optional: readonly (keyof T)[] = []
): Check {
  const keys = Object.keys(spec);
  return (v, at) => {
    if (!isRecord(v)) return [`${at}: not an object`];
    const extra = Object.keys(v).filter((k) => !keys.includes(k));
    const problems = extra.map((k) => `${at}.${k}: not in the CLI mirror`);
    for (const key of keys) {
      if (!(key in v)) {
        if (!optional.includes(key as keyof T)) problems.push(`${at}.${key}: missing`);
        continue;
      }
      problems.push(...spec[key as keyof T](v[key], `${at}.${key}`));
    }
    return problems;
  };
}

const agent = oneOf(AGENT_IDS);

/** An object of agent id to `value`. */
const byAgentOf =
  (value: Check): Check =>
  (v, at) =>
    isRecord(v)
      ? Object.entries(v).flatMap(([k, n]) => [...agent(k, `${at} key`), ...value(n, `${at}.${k}`)])
      : [`${at}: not an object`];

/** An object of repo id to `value`. */
const byRepoOf =
  (value: Check): Check =>
  (v, at) =>
    isRecord(v) ? Object.entries(v).flatMap(([k, n]) => value(n, `${at}.${k}`)) : [`${at}: not an object`];

const sessionsCheck = obj<KnowledgeSessions>(
  {
    count: num,
    days: num,
    byAgent: byAgentOf(num),
    byRepo: byRepoOf(byAgentOf(num)),
    lastAt: byRepoOf(byAgentOf(str)),
  },
  ['byRepo', 'lastAt']
);

const item = obj<KnowledgeItem>({
  id: str,
  text: str,
  source: obj<KnowledgeItem['source']>({
    kind: oneOf(SOURCE_KINDS),
    path: str,
    line: nullable(num),
    endLine: num,
  }, ['endLine']),
  repoId: nullable(str),
  loadedBy: arr(agent),
  heading: nullable(str),
  writtenAt: nullable(str),
  addedAt: str,
  onlyInFolder: arr(agent),
  importedBy: arr(str),
  memoryType: oneOf(MEMORY_TYPES),
  indexed: bool,
}, ['addedAt', 'onlyInFolder', 'importedBy', 'memoryType', 'indexed']);

const commandEvidence = obj<CommandEvidence>({
  itemId: str,
  command: str,
  at: nullable(str),
  sessionId: str,
  agent,
  branch: nullable(str),
  forbid: str,
  banned: str,
}, ['forbid', 'banned']);

const contextPart = obj<ContextPart>({
  label: str,
  path: nullable(str),
  tokens: nullable(num),
  measured: bool,
});

const snapshotCheck = obj<KnowledgeSnapshot>({
  version: oneOf([1]),
  takenAt: str,
  agents: arr(agent),
  repos: arr(
    obj<KnowledgeRepo>({ id: str, name: str, path: str, origin: nullable(str), connected: bool }, ['origin', 'connected'])
  ),
  items: arr(item),
  broken: arr(commandEvidence),
  stale: arr(obj<KnowledgeSnapshot['stale'][number]>({ itemId: str, reason: str })),
  repoFacts: arr(
    obj<RepoFacts>({ repoId: str, nodeVersion: nullable(str), engines: nullable(str), missingPaths: arr(str) })
  ),
  context: arr(obj<ContextCost>({ agent, repoId: str, parts: arr(contextPart) })),
  sessions: sessionsCheck,
  files: arr(obj<NonNullable<KnowledgeSnapshot['files']>[number]>({ path: str, text: str })),
  skills: arr(
    obj<SkillUse>({
      agent,
      name: str,
      source: oneOf(['user', 'project', 'plugin', 'built-in']),
      path: str,
      realPath: str,
      plugin: nullable(str),
      repoId: nullable(str),
      tokens: num,
      uses30: nullable(num),
      override: nullable(oneOf(SKILL_OVERRIDES)),
      descriptionCut: bool,
    }, ['realPath', 'override', 'descriptionCut'])
  ),
  skillFiles: arr(obj<NonNullable<KnowledgeSnapshot['skillFiles']>[number]>({ path: str, text: str })),
  skillListBudget: num,
  codexDocMaxBytes: num,
  giveFiles: arr(obj<GiveFile>({ agent, repoId: nullable(str), path: str })),
  skipped: arr(obj<UnreadFile>({ path: str, reason: oneOf(['not-text', 'too-big']), bytes: nullable(num) })),
  skillSources: arr(
    obj<SkillSourceCost>({
      source: oneOf(['user', 'project', 'plugin', 'built-in']),
      plugin: nullable(str),
      repoId: nullable(str),
      skills: num,
      uses30: nullable(num),
      tokensPerTurn: num,
      turns30: num,
      costPerUse: nullable(num),
      chats30: num,
      readTokens: num,
    }, ['chats30', 'readTokens'])
  ),
}, ['files', 'skills', 'skillFiles', 'skillListBudget', 'codexDocMaxBytes', 'giveFiles', 'skipped', 'skillSources']);

type ChangeOf<T extends Change['type']> = Extract<Change, { type: T }>;
const CHANGE_CHECKS: { [T in Change['type']]: Check } = {
  'file-edit': obj<ChangeOf<'file-edit'>>({ type: str, path: str, before: str, after: str }),
  'file-delete': obj<ChangeOf<'file-delete'>>({ type: str, path: str }),
  'file-create': obj<ChangeOf<'file-create'>>({ type: str, path: str, text: str }),
  'harbor-rule': obj<ChangeOf<'harbor-rule'>>({ type: str, text: str, repoId: nullable(str) }),
  guardrail: obj<ChangeOf<'guardrail'>>({
    type: str,
    pattern: str,
    message: str,
    repoId: nullable(str),
    mode: oneOf(['block', 'ask']),
  }),
  'plugin-setting': obj<ChangeOf<'plugin-setting'>>({
    type: str,
    path: str,
    plugin: str,
    value: nullable(bool),
    before: nullable(bool),
  }),
  none: obj<ChangeOf<'none'>>({ type: str }),
};
const change: Check = (v, at) => {
  if (!isRecord(v)) return [`${at}: not an object`];
  const type = v.type as Change['type'];
  const check = CHANGE_CHECKS[type];
  return check ? check(v, at) : [`${at}.type: ${String(v.type)} is not a change type`];
};

const findingCheck = obj<Finding>({
  id: str,
  kind: oneOf(FINDING_KINDS),
  repoId: nullable(str),
  short: str,
  question: str,
  why: str,
  evidence: arr(
    obj<FindingEvidence>(
      { text: str, path: nullable(str), line: nullable(num), loadedBy: arr(agent), note: str, bad: bool },
      ['loadedBy', 'note', 'bad']
    )
  ),
  proof: nullable(str),
  thinker: nullable(
    obj<NonNullable<Finding['thinker']>>({ by: oneOf(['local', 'claude', 'codex', 'api-key']), calls: num })
  ),
  options: arr(
    obj<FindingOption>({ id: str, label: str, detail: str, suggested: bool, changes: arr(change), open: str }, ['open'])
  ),
  status: oneOf(['open', 'done', 'skipped']),
});

const agentCounts: Check = (v, at) =>
  isRecord(v)
    ? Object.entries(v).flatMap(([k, n]) => [...agent(k, `${at} key`), ...num(n, `${at}.${k}`)])
    : [`${at}: not an object`];

const summaryCheck = obj<KnowledgeSummary>({
  takenAt: nullable(str),
  agents: arr(agent),
  repos: arr(obj<KnowledgeSummary['repos'][number]>({ id: str, name: str })),
  sessions: sessionsCheck,
  items: num,
  findingsOpen: num,
  tokensPerPrompt: agentCounts,
  tokensAfterCut: agentCounts,
});

describe.each(['multi', 'solo'])('knowledge contract fixtures (%s)', (mode) => {
  it('the snapshot matches the CLI mirror', () => {
    const snapshot = read(`snapshot.${mode}.json`);
    expect(snapshotCheck(snapshot, 'snapshot')).toEqual([]);
    const typed = snapshot as KnowledgeSnapshot;
    expect(typed.agents).toHaveLength(mode === 'multi' ? 4 : 1);
  });

  it('the summary matches the CLI mirror', () => {
    expect(summaryCheck(read(`summary.${mode}.json`), 'summary')).toEqual([]);
  });

  it('the findings match the CLI mirror', () => {
    const findings = read(`findings.${mode}.json`);
    expect(arr(findingCheck)(findings, 'findings')).toEqual([]);
  });
});

// The request and answer shapes of pick, edit and undo. The backend's route
// tests check its answers against its zod schemas; these keep the mirror's
// keys equal to them.
const decisionBodyCheck = obj<DecisionBody>({ optionId: str, itemIds: arr(str) }, ['itemIds']);
const itemEditBodyCheck = obj<ItemEditBody>({ text: str, alsoIds: arr(str) }, ['alsoIds']);
const itemEditResponseCheck = obj<ItemEditResponse>({
  changes: arr(change),
  historyId: nullable(str),
  editId: nullable(str),
});
const editAppliedResponseCheck = obj<EditAppliedResponse>({ historyId: nullable(str) });
const undoResponseCheck = obj<UndoResponse>({ changes: arr(change), undoneAt: str });

describe('pick, edit and undo shapes', () => {
  it('match the backend contract', () => {
    expect(decisionBodyCheck({ optionId: 'send' }, 'body')).toEqual([]);
    expect(decisionBodyCheck({ optionId: 'pick', itemIds: ['a', 'b'] }, 'body')).toEqual([]);
    expect(itemEditBodyCheck({ text: 'Use pnpm' }, 'body')).toEqual([]);
    const edit = { type: 'file-edit', path: '/r/AGENTS.md', before: 'a', after: 'b' };
    expect(itemEditResponseCheck({ changes: [edit], historyId: null, editId: 'e1' }, 'answer')).toEqual(
      []
    );
    expect(itemEditResponseCheck({ changes: [], historyId: 'h1', editId: null }, 'answer')).toEqual([]);
    expect(editAppliedResponseCheck({ historyId: 'h1' }, 'answer')).toEqual([]);
    expect(editAppliedResponseCheck({ historyId: null }, 'answer')).toEqual([]);
    expect(
      undoResponseCheck({ changes: [edit], undoneAt: '2026-12-06T09:00:00.000Z' }, 'answer')
    ).toEqual([]);
    expect(decisionBodyCheck({ optionId: 'pick', items: ['a'] }, 'body')).toEqual([
      'body.items: not in the CLI mirror',
    ]);
  });
});

describe('the contract checker', () => {
  it('refuses a key the mirror does not have', () => {
    const snapshot = read('snapshot.solo.json') as Record<string, unknown>;
    expect(snapshotCheck({ ...snapshot, extra: true }, 'snapshot')).toEqual([
      'snapshot.extra: not in the CLI mirror',
    ]);
  });

  it('refuses an agent the contract does not know', () => {
    const snapshot = read('snapshot.solo.json') as Record<string, unknown>;
    expect(snapshotCheck({ ...snapshot, agents: ['windsurf'] }, 'snapshot')).toHaveLength(1);
  });
});
