// Adversarial input for the knowledge scanner (QA): odd bytes, odd files,
// odd paths. The scan must never crash, hang, follow a link out, or leak a file.
// Scratch homes live under KM_QA_ROOT when set (the scanner skips /tmp only when
// told to; these tests pass `skipUnder: []`), else the OS temp dir.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { KnowledgeSnapshot } from '../knowledge/contract.js';
import { scanKnowledgeReport, type KnowledgeScanReport } from '../knowledge/scan.js';

const CLAUDE_ONLY = { claude: true, codex: false, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false } as const;
const ALL = { claude: true, codex: true, cursor: true, copilot: true, gemini: false, opencode: false, antigravity: false } as const;
const SECRET = 'QA-MADE-UP-SECRET-91c2';

let home: string;
let saved: string | undefined;
const repos: string[] = [];

function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function addRepo(name: string): string {
  const dir = join(home, 'code', name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
  repos.push(dir);
  writeRegistry();
  return dir;
}

function writeRegistry(): void {
  put(
    join(home, '.harbor', 'repos.json'),
    JSON.stringify({
      version: 1,
      repos: repos.map((path) => ({ originUrl: `github.com/example/${repos.indexOf(path)}`, path, addedAt: '2026-11-01T00:00:00.000Z' })),
    })
  );
}

const scan = (agents: typeof CLAUDE_ONLY | typeof ALL = CLAUDE_ONLY): Promise<KnowledgeScanReport> =>
  scanKnowledgeReport({ home, env: {}, now: new Date('2026-12-06T09:00:00.000Z'), agents, skipUnder: [], historyCache: null });

const itemsOf = (snapshot: KnowledgeSnapshot, path: string): string[] =>
  snapshot.items.filter((item) => item.source.path === path).map((item) => item.text);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(process.env['KM_QA_ROOT'] ?? tmpdir(), 'qa-scan-')));
  repos.length = 0;
  saved = process.env['HARBOR_HOME'];
  process.env['HARBOR_HOME'] = join(home, '.harbor');
});

afterEach(() => {
  if (saved === undefined) delete process.env['HARBOR_HOME'];
  else process.env['HARBOR_HOME'] = saved;
  try {
    execFileSync('chmod', ['-R', 'u+rwx', home]);
  } catch {
    // best effort before removal
  }
  rmSync(home, { recursive: true, force: true });
});

describe('line endings and byte order marks', () => {
  it('CRLF: rules carry no carriage return, and files[] holds the bytes on disk exactly', async () => {
    const repo = addRepo('crlf');
    const path = join(repo, 'CLAUDE.md');
    put(path, '# Rules\r\n\r\n- Use pnpm.\r\n- Never push to main.\r\n');
    const { snapshot } = await scan();
    expect(itemsOf(snapshot, path)).toEqual(['Use pnpm.', 'Never push to main.']);
    expect(snapshot.items.find((item) => item.text === 'Use pnpm.')?.heading).toBe('Rules');
    expect(snapshot.files?.find((file) => file.path === path)?.text).toBe(readFileSync(path, 'utf8'));
  });

  it('a BOM before the first heading: the heading is still a heading, not a rule', async () => {
    const repo = addRepo('bom');
    const path = join(repo, 'CLAUDE.md');
    put(path, '﻿# Rules\n\n- Use pnpm.\n');
    const { snapshot } = await scan();
    expect(itemsOf(snapshot, path)).toEqual(['Use pnpm.']);
    expect(snapshot.items.find((item) => item.text === 'Use pnpm.')?.heading).toBe('Rules');
  });

  it('a BOM before a .mdc frontmatter: the frontmatter is not read as rules', async () => {
    const repo = addRepo('bom-mdc');
    const path = join(repo, '.cursor', 'rules', 'style.mdc');
    put(path, '﻿---\ndescription: Style\nalwaysApply: true\n---\n- Use tabs.\n');
    const { snapshot } = await scan(ALL);
    expect(itemsOf(snapshot, path)).toEqual(['Use tabs.']);
  });

  it('no trailing newline: the last rule is still read', async () => {
    const repo = addRepo('no-eol');
    const path = join(repo, 'AGENTS.md');
    put(path, '- First.\n- Last rule');
    const { snapshot } = await scan(ALL);
    expect(itemsOf(snapshot, path)).toEqual(['First.', 'Last rule']);
  });
});

describe('empty, huge and junk files', () => {
  it('empty and whitespace-only files give no items and no crash', async () => {
    const repo = addRepo('empty');
    put(join(repo, 'CLAUDE.md'), '');
    put(join(repo, 'AGENTS.md'), ' \n\t\n\r\n   ');
    const { snapshot } = await scan(ALL);
    expect(snapshot.items.filter((item) => item.repoId === 'empty')).toEqual([]);
  });

  it('a 10 MB CLAUDE.md does not crash the scan and is reported, not silently dropped', async () => {
    const repo = addRepo('huge');
    put(join(repo, 'CLAUDE.md'), `- Use pnpm.\n${'- filler rule line\n'.repeat(10 * 1024 * 1024 / 18)}`);
    const started = Date.now();
    const report = await scan();
    expect(Date.now() - started).toBeLessThan(20_000);
    // The biggest cost a person can have must show up somewhere: as a skipped file or as a cost part.
    const mentioned =
      report.skipped.some((s) => s.path === join(repo, 'CLAUDE.md')) ||
      report.snapshot.context.some((c) => c.parts.some((p) => p.path === join(repo, 'CLAUDE.md')));
    expect(mentioned).toBe(true);
  }, 30_000);

  it('binary junk named CLAUDE.md gives no item holding NUL or replacement characters', async () => {
    const repo = addRepo('binary');
    const junk = Buffer.alloc(4096);
    for (let at = 0; at < junk.length; at += 1) junk[at] = (at * 37 + 11) % 256;
    put(join(repo, 'CLAUDE.md'), junk);
    const { snapshot } = await scan();
    const bad = snapshot.items.filter((item) => /[\u0000�]/.test(item.text));
    expect(bad).toEqual([]);
  });

  it('an unreadable (chmod 000) rules file does not crash the scan, and the other files are still read', async () => {
    const repo = addRepo('locked');
    put(join(repo, 'CLAUDE.md'), '- Hidden.\n');
    put(join(repo, 'AGENTS.md'), '- Visible.\n');
    chmodSync(join(repo, 'CLAUDE.md'), 0o000);
    const { snapshot } = await scan(ALL);
    expect(itemsOf(snapshot, join(repo, 'AGENTS.md'))).toEqual(['Visible.']);
  });
});

describe('text that is not plain ASCII', () => {
  it('keeps unicode, RTL text and emoji intact', async () => {
    const repo = addRepo('unicode');
    const path = join(repo, 'CLAUDE.md');
    const rules = ['השתמשו ב-pnpm בלבד.', 'Use 🚀 emoji in release notes.', 'Ünïcödé näme: café', 'Mixed ‮evil‬ direction'];
    put(path, rules.map((r) => `- ${r}`).join('\n') + '\n');
    const { snapshot } = await scan();
    expect(itemsOf(snapshot, path)).toEqual(rules);
  });
});

describe('frontmatter and fences', () => {
  it('an unclosed frontmatter block does not hide the rules below it', async () => {
    const repo = addRepo('fm');
    const path = join(repo, '.cursor', 'rules', 'open.mdc');
    put(path, '---\ndescription: never closed\n- Use tabs.\n');
    const { snapshot } = await scan(ALL);
    expect(itemsOf(snapshot, path)).toContain('Use tabs.');
  });

  it('a fence inside a longer fence does not end it', async () => {
    const repo = addRepo('fences');
    const path = join(repo, 'CLAUDE.md');
    put(path, '- Before.\n\n````md\n```bash\nrm -rf /\n```\n- Not a rule.\n````\n\n- After.\n');
    const { snapshot } = await scan();
    expect(itemsOf(snapshot, path)).toEqual(['Before.', 'After.']);
  });

  it('an unclosed fence does not crash the scan', async () => {
    const repo = addRepo('open-fence');
    const path = join(repo, 'CLAUDE.md');
    put(path, '- Before.\n\n```bash\nnpm install\n');
    const { snapshot } = await scan();
    expect(itemsOf(snapshot, path)).toEqual(['Before.']);
  });
});

describe('links and loops', () => {
  it('a symlinked folder inside the repo that points outside is never read', async () => {
    const repo = addRepo('dir-link');
    put(join(home, 'private', 'CLAUDE.md'), `- ${SECRET}\n`);
    symlinkSync(join(home, 'private'), join(repo, 'vendor'));
    const report = await scan();
    expect(JSON.stringify(report.snapshot)).not.toContain(SECRET);
  });

  it('a symlink loop (a file link to itself, a folder link to its parent) does not hang', async () => {
    const repo = addRepo('loop');
    put(join(repo, 'AGENTS.md'), '- Real.\n');
    symlinkSync('CLAUDE.md', join(repo, 'CLAUDE.md'));
    mkdirSync(join(repo, 'a'));
    symlinkSync('..', join(repo, 'a', 'up'));
    const report = await scan(ALL);
    expect(itemsOf(report.snapshot, join(repo, 'AGENTS.md'))).toEqual(['Real.']);
  });

  it('a CLAUDE.md import that names /dev/zero or a fifo is never read', async () => {
    const repo = addRepo('devices');
    put(join(repo, 'CLAUDE.md'), '- Rule.\n@/dev/zero\n@fifo.md\n');
    execFileSync('mkfifo', [join(repo, 'fifo.md')]);
    const started = Date.now();
    const report = await scan();
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(itemsOf(report.snapshot, join(repo, 'CLAUDE.md'))).toEqual(['Rule.']);
  }, 20_000);

  it('a CLAUDE.md that imports itself and a cycle of two files terminates', async () => {
    const repo = addRepo('import-cycle');
    put(join(repo, 'CLAUDE.md'), '@CLAUDE.md\n@a.md\n- Top.\n');
    put(join(repo, 'a.md'), '@b.md\n- A.\n');
    put(join(repo, 'b.md'), '@a.md\n- B.\n');
    const report = await scan();
    expect(itemsOf(report.snapshot, join(repo, 'CLAUDE.md'))).toEqual(['Top.']);
  });
});

describe('odd repos and paths', () => {
  it('a repo path with spaces, quotes and a newline is scanned and kept byte for byte', async () => {
    const repo = addRepo('my "odd"\nrepo name');
    put(join(repo, 'CLAUDE.md'), '- Odd path rule.\n');
    const { snapshot } = await scan();
    expect(snapshot.repos.map((r) => r.path)).toContain(repo);
    expect(itemsOf(snapshot, join(repo, 'CLAUDE.md'))).toEqual(['Odd path rule.']);
  });

  it('a git worktree registered on its own is folded into its main repo, not scanned twice', async () => {
    const repo = addRepo('main-repo');
    put(join(repo, 'CLAUDE.md'), '- Main rule.\n');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x'], { stdio: 'ignore' });
    const wt = join(home, 'code', 'wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt], { stdio: 'ignore' });
    repos.push(wt);
    writeRegistry();
    const { snapshot } = await scan();
    expect(snapshot.repos.map((r) => r.path)).toEqual([repo]);
  });

  it('a submodule-style nested repo is not read as part of its parent', async () => {
    const repo = addRepo('parent');
    put(join(repo, 'CLAUDE.md'), '- Parent.\n');
    const child = join(repo, 'vendor', 'child');
    mkdirSync(child, { recursive: true });
    put(join(child, '.git'), 'gitdir: ../../.git/modules/child\n');
    put(join(child, 'CLAUDE.md'), '- Child.\n');
    const { snapshot } = await scan();
    expect(snapshot.items.map((i) => i.text)).not.toContain('Child.');
  });

  it('a .git file with a gitdir pointing nowhere does not crash discovery', async () => {
    const repo = join(home, 'code', 'broken-git');
    mkdirSync(repo, { recursive: true });
    put(join(repo, '.git'), 'gitdir: /nowhere/at/all\n');
    put(join(repo, 'CLAUDE.md'), '- Rule.\n');
    repos.push(repo);
    writeRegistry();
    await expect(scan()).resolves.toBeDefined();
  });

  it('nesting deeper than the walk limit does not crash', async () => {
    const repo = addRepo('deep');
    let dir = repo;
    for (let n = 0; n < 40; n += 1) dir = join(dir, `d${n}`);
    put(join(dir, 'CLAUDE.md'), '- Deep.\n');
    await expect(scan()).resolves.toBeDefined();
  });

  it('300 repos scan in reasonable time', async () => {
    for (let n = 0; n < 300; n += 1) {
      const dir = join(home, 'code', `r${n}`);
      mkdirSync(join(dir, '.git'), { recursive: true });
      put(join(dir, 'CLAUDE.md'), `- Rule ${n}.\n`);
      repos.push(dir);
    }
    writeRegistry();
    const started = Date.now();
    const { snapshot } = await scan();
    expect(snapshot.repos).toHaveLength(300);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);
});
