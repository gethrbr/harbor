// `harbor needs` and `harbor history`: the app's three steps (decide, write,
// report) and its undo order (files, then the server), against a fake app.
// The files are real, in a scratch repo; HOME and HARBOR_HOME are scratch.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readRecords } from '../knowledge/apply/apply.js';
import type { Change } from '../knowledge/apply/changes.js';
import { writeChanges } from '../knowledge/apply/write-through.js';
import type { Finding } from '../knowledge/contract.js';
import type { Session } from '../console-api.js';

/** The fake Harbor app: open findings, pending decisions, History. */
interface FakeEntry {
  id: string;
  at: string;
  findingId: string | null;
  summary: string;
  changes: Change[];
  undo: Change[];
  undoneAt: string | null;
}
const app = vi.hoisted(() => ({
  findings: [] as unknown[],
  history: [] as unknown[],
  pending: new Map<string, unknown>(),
  calls: [] as string[],
  failUndo: false,
  items: [] as unknown[],
}));

vi.mock('../knowledge/app-api.js', () => ({
  openFindings: vi.fn(async () => (app.findings as Finding[]).filter((f) => f.status === 'open')),
  skippedFindings: vi.fn(async () => (app.findings as Finding[]).filter((f) => f.status === 'skipped')),
  setSkipped: vi.fn(async (_s: Session, id: string, skipped: boolean) => {
    app.calls.push(`skip ${id} ${skipped}`);
    const finding = (app.findings as Finding[]).find((f) => f.id === id)!;
    finding.status = skipped ? 'skipped' : 'open';
    return finding.status;
  }),
  knowledgeItems: vi.fn(async () => app.items),
  decide: vi.fn(async (_s: Session, id: string, body: { optionId: string; itemIds?: string[] }) => {
    app.calls.push(`decide ${id} ${body.optionId}${body.itemIds ? ` ${body.itemIds.join(',')}` : ''}`);
    const finding = (app.findings as Finding[]).find((f) => f.id === id)!;
    const option = finding.options.find((o) => o.id === body.optionId)!;
    const files = (option.changes as Change[]).filter((c) => c.type.startsWith('file-'));
    app.pending.set(id, { option, files });
    return { changes: files };
  }),
  reportApplied: vi.fn(async (_s: Session, id: string, body: { ok: boolean; error?: string }) => {
    app.calls.push(`applied ${id} ${body.ok}${body.error ? ` ${body.error}` : ''}`);
    const pending = app.pending.get(id) as { option: { label: string }; files: Change[] } | undefined;
    app.pending.delete(id);
    if (!body.ok || pending === undefined) return { status: 'open', historyId: null };
    const finding = (app.findings as Finding[]).find((f) => f.id === id)!;
    finding.status = 'done';
    const entry: FakeEntry = {
      id: `chist${app.history.length}abcdef`,
      at: new Date(Date.now() + app.history.length).toISOString(),
      findingId: id,
      summary: pending.option.label,
      changes: pending.files,
      undo: pending.files.map((c) => (c.type === 'file-edit' ? { ...c, before: c.after, after: c.before } : c)),
      undoneAt: null,
    };
    app.history.push(entry);
    return { status: 'done', historyId: entry.id };
  }),
  historyEntries: vi.fn(async () => app.history),
  undoEntry: vi.fn(async (_s: Session, id: string) => {
    app.calls.push(`undo ${id}`);
    if (app.failUndo) throw new Error('Harbor did not answer.');
    const entry = (app.history as FakeEntry[]).find((e) => e.id === id)!;
    entry.undoneAt = new Date().toISOString();
    return { changes: entry.undo, undoneAt: entry.undoneAt };
  }),
}));

// The scan's projects, for `--project`.
vi.mock('../knowledge/items-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/items-api.js')>()),
  summary: vi.fn(async () => ({ repos: [{ id: 'shop', name: 'shop' }, { id: 'docs', name: 'docs' }] })),
}));

const { runNeeds, renderNeeds, needsExitCode } = await import('../commands/needs.js');
const { runHistory, renderHistory } = await import('../commands/history.js');

const ENDPOINTS = { apiUrl: 'http://localhost:4240/v1', mcpUrl: 'http://localhost:4240/mcp', webUrl: 'http://localhost:4240' };
const SESSION: Session = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };

let scratch: string;
let repo: string;
let home: string;
let rules: string;
let shown: string[];

const BEFORE = '# Rules\n\n- Use npm.\n- Use yarn for the web app.\n';
const AFTER = '# Rules\n\n- Use npm.\n';

function deps(scanned: ReadonlySet<string> = new Set([rules])) {
  return {
    session: async () => SESSION,
    scan: vi.fn(async () => ({ files: scanned })),
    home,
    show: (text: string) => shown.push(text),
  };
}

/** A terminal that answers `answer` to the one question. */
function terminal(answer: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  setTimeout(() => input.write(`${answer}\n`), 5);
  return { input, output, terminal: false };
}

function staleFinding(): Finding {
  return {
    id: 'cfinding0000stale1',
    kind: 'stale',
    repoId: 'shop',
    short: 'yarn',
    question: 'This says to use yarn. The repo uses npm now. Change it?',
    why: 'package-lock.json is in the repo and yarn.lock is not.',
    evidence: [{ text: 'Use yarn for the web app.', path: rules, line: 4, loadedBy: ['claude'] }],
    proof: null,
    thinker: null,
    options: [
      { id: 'remove', label: 'Remove the line', detail: 'Takes it out of CLAUDE.md.', suggested: true, changes: [{ type: 'file-edit', path: rules, before: BEFORE, after: AFTER }] },
      { id: 'keep', label: 'Keep it', detail: '', suggested: false, changes: [{ type: 'none' }] },
      { id: 'open', label: 'Open the file', detail: '', suggested: false, changes: [], open: rules },
    ],
    status: 'open',
  };
}

function blockFinding(): Finding {
  return {
    id: 'cfinding0000broke2',
    kind: 'broken',
    repoId: null,
    short: 'force push',
    question: 'Your agents pushed with --force 3 times. Block it?',
    why: 'A rule says never to force push.',
    evidence: [
      { text: 'Never force push.', path: rules, line: 2 },
      { text: 'Never rebase main.', path: rules, line: 3 },
    ],
    proof: 'git push --force, 3 times this week',
    thinker: null,
    options: [
      { id: 'block', label: 'Block git push --force', detail: '', suggested: true, changes: [{ type: 'guardrail', pattern: 'git push --force', message: 'No.', repoId: null, mode: 'block' }] },
      { id: 'pick', label: 'Let me pick', detail: '', suggested: false, changes: [{ type: 'harbor-rule', text: 'x', repoId: null }] },
    ],
    status: 'open',
  };
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-needs-')));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'shop');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  rules = join(repo, 'CLAUDE.md');
  writeFileSync(rules, BEFORE);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'r'], { cwd: repo });
  app.findings = [staleFinding(), blockFinding()];
  app.history = [];
  app.pending.clear();
  app.calls = [];
  app.failUndo = false;
  app.items = [];
  shown = [];
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  rmSync(scratch, { recursive: true, force: true });
});

const base = { endpoints: ENDPOINTS, interactive: false, yes: false };

describe('harbor needs', () => {
  it('lists the open cards numbered, in the app words', async () => {
    const result = await runNeeds({ ...base, action: 'list', args: [], deps: deps() });
    const text = renderNeeds(result);
    expect(text).toContain('2 things need you.');
    expect(text).toMatch(/1 {2}stale1 {2}Out of date · shop/);
    expect(text).toContain('Your agents pushed with --force 3 times. Block it?');
  });

  // `--project` is the app's picker: only that project's cards, numbered as
  // listed, so `show 1` and `fix 1` mean the card the list called 1.
  it('--project lists only that project\'s cards, and show and fix count in that list', async () => {
    const first = { ...blockFinding(), id: 'cfinding0000docs03', repoId: 'docs' };
    app.findings = [first, staleFinding(), blockFinding()];
    const listed = await runNeeds({ ...base, action: 'list', args: [], project: 'shop', deps: deps() });
    expect(listed.action === 'list' && listed.findings.map((f) => f.id)).toEqual(['cfinding0000stale1']);
    const text = renderNeeds(listed);
    expect(text).toContain('1 thing needs you in shop.');
    expect(text).toContain('See one:  harbor needs show <n> --project shop   Choose:  harbor needs fix <n> <choice> --project shop');
    const shownCard = await runNeeds({ ...base, action: 'show', args: ['1'], project: 'shop', deps: deps() });
    expect(shownCard.action === 'show' && shownCard.finding.id).toBe('cfinding0000stale1');
    // By folder too: the app's summary names no paths, so the files in it say which.
    app.items = [{ id: 'i1', text: 'Use npm.', source: { kind: 'claude-md', path: rules, line: 3 }, repoId: 'shop', loadedBy: ['claude'], heading: null, writtenAt: null }];
    const byFolder = await runNeeds({ ...base, action: 'list', args: [], project: '.', cwd: repo, deps: deps() });
    expect(byFolder).toEqual(listed);
    expect(renderNeeds(await runNeeds({ ...base, action: 'list', args: [], project: 'docs', deps: deps() }))).toContain(
      '1 thing needs you in docs.'
    );
    // Without it, every card, as before.
    const every = await runNeeds({ ...base, action: 'list', args: [], deps: deps() });
    expect(every).toEqual({ action: 'list', findings: app.findings });
  });

  // The app's Skip: the card leaves the list on the server, writes nothing and
  // is not in History; unskip numbers from the skipped list.
  it('skip takes a card off the list, skipped lists it, and unskip puts it back', async () => {
    const skipped = await runNeeds({ ...base, action: 'skip', args: ['1'], deps: deps() });
    expect(renderNeeds(skipped)).toBe(
      'Skipped: This says to use yarn. The repo uses npm now. Change it?\nPut it back: harbor needs unskip stale1'
    );
    expect(app.calls).toEqual(['skip cfinding0000stale1 true']);
    expect(app.history).toEqual([]);
    expect(renderNeeds(await runNeeds({ ...base, action: 'list', args: [], deps: deps() }))).toContain('1 thing needs you.');
    const listed = renderNeeds(await runNeeds({ ...base, action: 'skipped', args: [], deps: deps() }));
    expect(listed).toContain('1 card skipped.');
    expect(listed).toMatch(/1 {2}stale1 {2}Out of date · shop/);
    const back = await runNeeds({ ...base, action: 'unskip', args: ['1'], deps: deps() });
    expect(renderNeeds(back)).toMatch(/^Back in harbor needs: /);
    expect(renderNeeds(await runNeeds({ ...base, action: 'list', args: [], deps: deps() }))).toContain('2 things need you.');
    expect(renderNeeds(await runNeeds({ ...base, action: 'skipped', args: [], deps: deps() }))).toMatch(/^You skipped nothing\./);
    await expect(runNeeds({ ...base, action: 'unskip', args: ['1'], deps: deps() })).rejects.toThrow(/^You skipped nothing\.$/);
    // Out of range names the skipped list, not `harbor needs`.
    await runNeeds({ ...base, action: 'skip', args: ['1'], deps: deps() });
    await expect(runNeeds({ ...base, action: 'unskip', args: ['3'], deps: deps() })).rejects.toThrow(
      'There is no card 3: harbor needs skipped lists 1 card, 1 to 1.'
    );
  });

  // The id the app prints is a card id's last six characters; some are all digits.
  it('an id of all digits is read as the id, not as a number in the list', async () => {
    const cards = app.findings as Finding[];
    cards[0]!.id = 'cfinding0000123456';
    cards[1]!.id = 'cfinding0000000002';
    const byDigits = await runNeeds({ ...base, action: 'skip', args: ['123456'], deps: deps() });
    expect(byDigits.action === 'skip' && byDigits.finding.id).toBe('cfinding0000123456');
    // `000002` is the second card's id, which is now first on the list.
    const leading = await runNeeds({ ...base, action: 'skip', args: ['000002'], deps: deps() });
    expect(leading.action === 'skip' && leading.finding.id).toBe('cfinding0000000002');
    // A small number still picks by place.
    const back = await runNeeds({ ...base, action: 'unskip', args: ['2'], deps: deps() });
    expect(back.action === 'unskip' && back.finding.id).toBe('cfinding0000000002');
  });

  it('says so when nothing needs you', async () => {
    app.findings = [];
    expect(renderNeeds(await runNeeds({ ...base, action: 'list', args: [], deps: deps() }))).toMatch(/^Nothing needs you/);
  });

  it('shows one card: why, the evidence and each choice with what it changes', async () => {
    const text = renderNeeds(await runNeeds({ ...base, action: 'show', args: ['1'], deps: deps() }));
    expect(text).toContain('Why: package-lock.json is in the repo');
    expect(text).toMatch(/shop\/CLAUDE\.md:4 {2}Use yarn for the web app\. {2}\(read by claude\)/);
    expect(text).toContain('Remove the line   (suggested)   [remove]');
    expect(text).toMatch(/Changes: \S*shop\/CLAUDE\.md -1 line/);
    expect(text).toContain('Changes: Nothing changes');
    expect(text).toContain('Choose one:  harbor needs fix stale1 <choice>');
  });

  it('fix with --yes: decides, shows the diff, writes, reports, and History has it', async () => {
    const d = deps();
    const result = await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: d });
    expect(readFileSync(rules, 'utf8')).toBe(AFTER);
    expect(app.calls).toEqual(['decide cfinding0000stale1 remove', 'applied cfinding0000stale1 true']);
    expect(shown.join('\n')).toContain('-- Use yarn for the web app.');
    expect(result.action === 'fix' && result.outcome).toBe('done');
    expect(renderNeeds(result)).toContain('Done: Remove the line. Undo it: harbor history undo abcdef');
    expect(d.scan).toHaveBeenCalledOnce();
    expect(await readRecords()).toHaveLength(1);
  });

  it('a no at the question writes nothing and tells the app, which takes its side back', async () => {
    const result = await runNeeds({ ...base, action: 'fix', args: ['stale1', '1'], interactive: true, io: terminal('n'), deps: deps() });
    expect(readFileSync(rules, 'utf8')).toBe(BEFORE);
    expect(app.calls[1]).toBe('applied cfinding0000stale1 false Nothing was changed: you chose Cancel.');
    expect(result.action === 'fix' && result.outcome).toBe('cancelled');
    expect(needsExitCode(result)).toBe(0);
  });

  it('a yes at the question writes', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], interactive: true, io: terminal('y'), deps: deps() });
    expect(readFileSync(rules, 'utf8')).toBe(AFTER);
  });

  it('with no terminal and no --yes, refuses before anything is decided', async () => {
    await expect(runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], deps: deps() })).rejects.toThrow(
      /no terminal to ask in\. To go ahead: harbor needs fix stale1 remove --yes/
    );
    expect(app.calls).toEqual([]);
  });

  it('refuses a file the scan of this Mac did not read, and the app hears it failed', async () => {
    const result = await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps(new Set()) });
    expect(readFileSync(rules, 'utf8')).toBe(BEFORE);
    expect(result.action === 'fix' && result.outcome).toBe('failed');
    expect(app.calls[1]).toMatch(/^applied cfinding0000stale1 false .*was not in Harbor's last scan/);
    expect(needsExitCode(result)).toBe(1);
  });

  it('a file edited since the scan is not written, and says to read this Mac again', async () => {
    writeFileSync(rules, `${BEFORE}- Something new.\n`);
    const result = await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps() });
    expect(renderNeeds(result)).toMatch(/The files were not changed\..*harbor knowledge --send/);
    expect(readFileSync(rules, 'utf8')).toContain('Something new');
  });

  it('a Harbor-side choice asks nothing, scans nothing and writes no file', async () => {
    const d = deps();
    const result = await runNeeds({ ...base, action: 'fix', args: ['2', 'block'], deps: d });
    expect(result.action === 'fix' && result.outcome).toBe('done');
    expect(d.scan).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    expect(app.calls).toEqual(['decide cfinding0000broke2 block', 'applied cfinding0000broke2 true']);
  });

  it('an "open" choice decides nothing and names the file', async () => {
    const result = await runNeeds({ ...base, action: 'fix', args: ['1', 'open'], deps: deps() });
    expect(renderNeeds(result)).toMatch(/^Open .*CLAUDE\.md and change it by hand/);
    expect(app.calls).toEqual([]);
  });

  it('"Let me pick" takes the rows after the choice and sends their rule ids', async () => {
    app.items = [
      { id: 'item-a', text: 'Never force push.', source: { kind: 'claude-md', path: rules, line: 2 } },
      { id: 'item-b', text: 'Never rebase main.', source: { kind: 'claude-md', path: rules, line: 3 } },
    ];
    await runNeeds({ ...base, action: 'fix', args: ['2', 'pick', '2'], deps: deps() });
    expect(app.calls[0]).toBe('decide cfinding0000broke2 pick item-b');
    await expect(runNeeds({ ...base, action: 'fix', args: ['1', 'keep', '9'], deps: deps() })).rejects.toThrow(/Name the rows by their numbers/);
  });

  it('"Let me pick" without rows says how', async () => {
    await expect(runNeeds({ ...base, action: 'fix', args: ['2', 'pick'], deps: deps() })).rejects.toThrow(/harbor needs fix broke2 pick 1,2/);
  });

  it('an unknown card or choice says what there is', async () => {
    await expect(runNeeds({ ...base, action: 'show', args: ['7'], deps: deps() })).rejects.toThrow(/There is no card 7: harbor needs lists 2 cards/);
    await expect(runNeeds({ ...base, action: 'fix', args: ['1', 'maybe'], deps: deps() })).rejects.toThrow(/Pick one of: 1 \(remove\), 2 \(keep\), 3 \(open\)/);
  });
});

describe('harbor history', () => {
  it('lists the changes, newest first, and which can be undone', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps() });
    const text = renderHistory(await runHistory({ ...base, action: 'list', args: [], last: false, deps: deps() }));
    expect(text).toContain('1 change; 1 can be undone.');
    expect(text).toMatch(/bcdef {2}0 min ago {2}Remove the line/);
  });

  it('undo puts the file back from the record, then tells the app', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps() });
    const d = deps();
    const result = await runHistory({ ...base, action: 'undo', args: [], last: true, deps: d });
    expect(readFileSync(rules, 'utf8')).toBe(BEFORE);
    expect(result.action === 'undo' && result.outcome).toBe('undone');
    expect(app.calls.at(-1)).toBe('undo chist0abcdef');
    // The record did it: no scan, no question.
    expect(d.scan).not.toHaveBeenCalled();
    expect(renderHistory(result)).toBe('Undone: "Remove the line".');
  });

  it('undoes a change the app made: the same undo record, written by the shared applier', async () => {
    // The app's door: its IPC handler runs writeChanges with its own dialog.
    const change: Change = { type: 'file-edit', path: rules, before: BEFORE, after: AFTER };
    expect((await writeChanges([change], async () => true, { files: new Set([rules]) }, home)).ok).toBe(true);
    app.history = [{ id: 'chistfromtheapp1', at: new Date().toISOString(), findingId: null, summary: 'Removed a line', changes: [change], undo: [{ ...change, before: AFTER, after: BEFORE }], undoneAt: null }];
    await runHistory({ ...base, action: 'undo', args: ['theapp1'], last: false, deps: deps() });
    expect(readFileSync(rules, 'utf8')).toBe(BEFORE);
  });

  it('without a record, writes the entry\'s reverse changes after the same question', async () => {
    const change: Change = { type: 'file-edit', path: rules, before: BEFORE, after: AFTER };
    writeFileSync(rules, AFTER);
    app.history = [{ id: 'chistnorecord1', at: new Date().toISOString(), findingId: null, summary: 'Removed a line', changes: [change], undo: [{ ...change, before: AFTER, after: BEFORE }], undoneAt: null }];
    const refused = await runHistory({ ...base, action: 'undo', args: ['record1'], last: false, deps: deps() });
    expect(refused.action === 'undo' && refused.outcome).toBe('failed');
    expect(readFileSync(rules, 'utf8')).toBe(AFTER);
    const d = deps();
    await runHistory({ ...base, action: 'undo', args: ['record1'], last: false, yes: true, deps: d });
    expect(readFileSync(rules, 'utf8')).toBe(BEFORE);
    expect(d.scan).toHaveBeenCalledOnce();
  });

  it('a file edited since stays as it is, and nothing is undone on the server', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps() });
    writeFileSync(rules, `${AFTER}- Mine.\n`);
    const result = await runHistory({ ...base, action: 'undo', args: [], last: true, deps: deps() });
    expect(result.action === 'undo' && result.outcome).toBe('failed');
    expect(readFileSync(rules, 'utf8')).toContain('Mine');
    expect(app.calls.filter((c) => c.startsWith('undo'))).toEqual([]);
  });

  it('files back but the server did not answer: says to run it again', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps() });
    app.failUndo = true;
    const result = await runHistory({ ...base, action: 'undo', args: [], last: true, deps: deps() });
    expect(renderHistory(result)).toMatch(/The files are back, but Harbor could not record the undo\..*harbor history undo abcdef again/);
    app.failUndo = false;
    const again = await runHistory({ ...base, action: 'undo', args: ['bcdef'], last: false, deps: deps() });
    expect(again.action === 'undo' && again.outcome).toBe('undone');
  });

  it('an undone change says so; --last with nothing left says so', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['2', 'block'], deps: deps() });
    await runHistory({ ...base, action: 'undo', args: [], last: true, deps: deps() });
    const twice = await runHistory({ ...base, action: 'undo', args: ['bcdef'], last: false, deps: deps() });
    expect(renderHistory(twice)).toMatch(/was already undone/);
    await expect(runHistory({ ...base, action: 'undo', args: [], last: true, deps: deps() })).rejects.toThrow(/Nothing to undo/);
  });

  it('the app undoes a change the CLI made: the record is found from the History row', async () => {
    await runNeeds({ ...base, action: 'fix', args: ['1', 'remove'], yes: true, deps: deps() });
    const { putFilesBack } = await import('../knowledge/apply/write-through.js');
    const row = (app.history as FakeEntry[])[0]!;
    expect((await putFilesBack(row, async () => false, async () => ({ files: new Set<string>() }), home)).ok).toBe(true);
    expect(readFileSync(rules, 'utf8')).toBe(BEFORE);
  });

  it("undoes a project's skill setting from a fresh CLI: it scans first, so the repo is known", async () => {
    const { putFilesBack } = await import('../knowledge/apply/write-through.js');
    const { setScannedRepos } = await import('../knowledge/apply/skill-settings.js');
    mkdirSync(join(repo, '.claude'));
    const settings = join(repo, '.claude', 'settings.local.json');
    const change: Change = { type: 'skill-setting', path: settings, skill: 'db-migrate', value: 'off', before: null };
    setScannedRepos([repo]);
    expect(await writeChanges([change], async () => true, { files: new Set<string>() }, home)).toEqual({ ok: true });
    expect(readFileSync(settings, 'utf8')).toContain('db-migrate');
    // A new `harbor` process: no scan has run yet.
    setScannedRepos([]);
    const scan = vi.fn(async () => {
      setScannedRepos([repo]);
      return { files: new Set<string>() };
    });
    const entry: FakeEntry = { id: 'chistsetting1', at: new Date().toISOString(), findingId: null, summary: 'Turn them off', changes: [change], undo: [], undoneAt: null };
    expect((await putFilesBack(entry, async () => false, scan, home)).ok).toBe(true);
    expect(scan).toHaveBeenCalledOnce();
    // Harbor made the file, so putting it back removes it.
    expect(existsSync(settings)).toBe(false);
  });
});
