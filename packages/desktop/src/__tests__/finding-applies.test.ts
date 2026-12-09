import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ApplyResult, Change } from '../../../cli/src/knowledge/apply/changes.js';
import {
  applyFinding,
  CLOSED_BEFORE_WRITING,
  fileJournal,
  JOURNAL_MAX_AGE_MS,
  reportOfResult,
  settleJournal,
  type ApplyJournal,
  type JournalEntry,
} from '../finding-applies.js';
import type { AppliedReport, FindingApplied } from '../local-app.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const edit = (path: string, before: string, after: string): Change => ({ type: 'file-edit', path, before, after });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-finding-applies-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A journal in memory that records every call. */
function memoryJournal(start: JournalEntry[] = []): ApplyJournal & { entries: JournalEntry[]; calls: string[] } {
  const box = { entries: [...start], calls: [] as string[] };
  return {
    get entries() {
      return box.entries;
    },
    calls: box.calls,
    list: async () => [...box.entries],
    add: async (entry) => {
      box.calls.push(`add ${entry.findingId}`);
      box.entries = [...box.entries.filter((e) => e.findingId !== entry.findingId), entry];
    },
    remove: async (findingId) => {
      box.calls.push(`remove ${findingId}`);
      box.entries = box.entries.filter((e) => e.findingId !== findingId);
    },
  };
}

function reporter(answer: FindingApplied | null = { status: 'done', historyId: 'h1' }): {
  report: (id: string, body: AppliedReport) => Promise<FindingApplied | null>;
  sent: Array<[string, AppliedReport]>;
} {
  const sent: Array<[string, AppliedReport]> = [];
  return {
    sent,
    report: async (id, body) => {
      sent.push([id, body]);
      return answer;
    },
  };
}

describe('applyFinding', () => {
  it('journals before writing, reports from the app, and drops the entry once Harbor has heard it', async () => {
    const journal = memoryJournal();
    const { report, sent } = reporter();
    const order: string[] = [];
    const write = async (): Promise<ApplyResult> => {
      order.push(`write with journal [${journal.entries.map((e) => e.findingId).join(',')}]`);
      return { ok: true };
    };

    const reply = await applyFinding({ journal, write, report, now: () => NOW }, 'f1', [edit('/r/CLAUDE.md', 'a', 'b')]);

    expect(order).toEqual(['write with journal [f1]']);
    expect(sent).toEqual([['f1', { ok: true }]]);
    expect(reply).toEqual({ ok: true, applied: { status: 'done', historyId: 'h1' } });
    expect(journal.entries).toEqual([]);
  });

  it('reports a Cancel as not written, with the reason', async () => {
    const journal = memoryJournal();
    const { report, sent } = reporter({ status: 'open', historyId: null });
    const write = async (): Promise<ApplyResult> => ({ ok: false, error: 'You chose Cancel', cancelled: true });

    const reply = await applyFinding({ journal, write, report, now: () => NOW }, 'f1', [edit('/r/CLAUDE.md', 'a', 'b')]);

    expect(sent).toEqual([['f1', { ok: false, error: 'You chose Cancel' }]]);
    expect(reply.applied).toEqual({ status: 'open', historyId: null });
    expect(journal.entries).toEqual([]);
  });

  it('keeps the entry when Harbor could not be told, and says so with applied: null', async () => {
    const journal = memoryJournal();
    const { report } = reporter(null);
    const reply = await applyFinding(
      { journal, write: async () => ({ ok: true }), report, now: () => NOW },
      'f1',
      [edit('/r/CLAUDE.md', 'a', 'b')]
    );
    expect(reply).toEqual({ ok: true, applied: null });
    expect(journal.entries.map((e) => e.findingId)).toEqual(['f1']);
  });

  it('still writes and reports when the journal cannot be saved', async () => {
    const broken: ApplyJournal = {
      list: async () => [],
      add: async () => {
        throw new Error('disk full');
      },
      remove: async () => undefined,
    };
    const { report, sent } = reporter();
    const reply = await applyFinding({ journal: broken, write: async () => ({ ok: true }), report, now: () => NOW }, 'f1', []);
    expect(reply.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe('settleJournal', () => {
  const at = new Date(NOW - 60_000).toISOString();
  const files = (map: Record<string, string>) => async (path: string): Promise<string | null> => (path in map ? map[path]! : null);

  it('reports a write that landed in full as written, so it reaches Changes with its Undo', async () => {
    const journal = memoryJournal([{ findingId: 'f1', at, changes: [edit('/r/CLAUDE.md', 'old', '@AGENTS.md\nold')] }]);
    const { report, sent } = reporter();
    const settled = await settleJournal({ journal, report, readText: files({ '/r/CLAUDE.md': '@AGENTS.md\nold' }), now: () => NOW });
    expect(settled).toEqual(['f1']);
    expect(sent).toEqual([['f1', { ok: true }]]);
    expect(journal.entries).toEqual([]);
  });

  it('reports a write that never touched its files as not written, so Harbor takes its side back', async () => {
    const journal = memoryJournal([{ findingId: 'f1', at, changes: [edit('/r/CLAUDE.md', 'old', 'new')] }]);
    const { report, sent } = reporter({ status: 'open', historyId: null });
    await settleJournal({ journal, report, readText: files({ '/r/CLAUDE.md': 'old' }), now: () => NOW });
    expect(sent).toEqual([['f1', { ok: false, error: CLOSED_BEFORE_WRITING }]]);
    expect(journal.entries).toEqual([]);
  });

  it('leaves a write that only partly landed for the person', async () => {
    const journal = memoryJournal([
      { findingId: 'f1', at, changes: [edit('/r/CLAUDE.md', 'a', 'b'), edit('/r/AGENTS.md', 'x', 'y')] },
    ]);
    const { report, sent } = reporter();
    await settleJournal({ journal, report, readText: files({ '/r/CLAUDE.md': 'b', '/r/AGENTS.md': 'x' }), now: () => NOW });
    expect(sent).toEqual([]);
    expect(journal.entries).toHaveLength(1);
  });

  it('keeps an entry Harbor could not hear, for the next start', async () => {
    const journal = memoryJournal([{ findingId: 'f1', at, changes: [edit('/r/CLAUDE.md', 'a', 'b')] }]);
    const { report } = reporter(null);
    expect(await settleJournal({ journal, report, readText: files({ '/r/CLAUDE.md': 'b' }), now: () => NOW })).toEqual([]);
    expect(journal.entries).toHaveLength(1);
  });

  it('drops an entry older than a week unread', async () => {
    const old = new Date(NOW - JOURNAL_MAX_AGE_MS - 1).toISOString();
    const journal = memoryJournal([{ findingId: 'f1', at: old, changes: [edit('/r/CLAUDE.md', 'a', 'b')] }]);
    const { report, sent } = reporter();
    await settleJournal({ journal, report, readText: files({ '/r/CLAUDE.md': 'b' }), now: () => NOW });
    expect(sent).toEqual([]);
    expect(journal.entries).toEqual([]);
  });

  it('leaves an entry holding a skill setting, which it cannot read back', async () => {
    const setting = { type: 'skill-setting', path: '/h/.claude/settings.json', skill: 'x', value: false, before: null } as unknown as Change;
    const journal = memoryJournal([{ findingId: 'f1', at, changes: [setting] }]);
    const { report, sent } = reporter();
    await settleJournal({ journal, report, readText: files({}), now: () => NOW });
    expect(sent).toEqual([]);
    expect(journal.entries).toHaveLength(1);
  });
});

describe('fileJournal', () => {
  it('keeps entries across instances, owner-only, and two adds in a row keep both', async () => {
    const path = join(dir, 'nested', 'finding-applies.json');
    const one = fileJournal(path);
    await Promise.all([
      one.add({ findingId: 'f1', at: 'x', changes: [] }),
      one.add({ findingId: 'f2', at: 'y', changes: [] }),
    ]);
    const again = fileJournal(path);
    expect((await again.list()).map((e) => e.findingId)).toEqual(['f1', 'f2']);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await again.remove('f1');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([{ findingId: 'f2', at: 'y', changes: [] }]);
  });

  it('reads an unreadable file as empty', async () => {
    const path = join(dir, 'finding-applies.json');
    writeFileSync(path, 'not json');
    expect(await fileJournal(path).list()).toEqual([]);
  });
});

describe('reportOfResult', () => {
  it('sends ok, and the reason only when there is one', () => {
    expect(reportOfResult({ ok: true })).toEqual({ ok: true });
    expect(reportOfResult({ ok: false, error: 'no' })).toEqual({ ok: false, error: 'no' });
  });
});
