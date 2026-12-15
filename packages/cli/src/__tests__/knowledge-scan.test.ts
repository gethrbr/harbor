// The scanner end to end, on a made-up Mac in a scratch HOME: the snapshot must
// match the golden file. `UPDATE_GOLDEN=1` rewrites the golden file; read the diff
// before committing it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { knowledgeExitCode, renderKnowledge, runKnowledge, underLimit } from '../commands/knowledge.js';
import type { KnowledgeSnapshot } from '../knowledge/contract.js';
import { codexSettingsOf } from '../knowledge/codex-config.js';
import { claudeProjectSlug } from '../knowledge/discover.js';
import { scanKnowledge } from '../knowledge/scan.js';
import { itemId } from '../knowledge/split.js';
import { SCAN_AT, SECRET_TEXT, buildKnowledgeHome, type KnowledgeHome } from './helpers/knowledge-home.js';

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'knowledge', 'snapshot.golden.json');
const ALL = { claude: true, codex: true, cursor: true, copilot: true, gemini: false, opencode: false, antigravity: false } as const;
/** Who loads an item, and who loads it only in its folder. */
interface KnowledgeItemView {
  loadedBy: string[];
  onlyInFolder: string[];
}

const CLAUDE_ONLY = { claude: true, codex: false, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false } as const;

let fixture: KnowledgeHome;
let savedHarborHome: string | undefined;

beforeEach(() => {
  fixture = buildKnowledgeHome();
  savedHarborHome = process.env['HARBOR_HOME'];
  // Read at call time by the repo registry, so this test's Harbor folder is the scratch one.
  process.env['HARBOR_HOME'] = join(fixture.home, '.harbor');
});

afterEach(() => {
  if (savedHarborHome === undefined) delete process.env['HARBOR_HOME'];
  else process.env['HARBOR_HOME'] = savedHarborHome;
  rmSync(fixture.home, { recursive: true, force: true });
});

const scan = (agents: typeof ALL | typeof CLAUDE_ONLY = ALL): Promise<KnowledgeSnapshot> =>
  scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents, skipUnder: [] });

/**
 * The snapshot with the scratch home written as `/HOME`, and every item id
 * recomputed from the rewritten path, so the golden file does not depend on
 * where the temp folder was.
 */
function portable(snapshot: KnowledgeSnapshot, home: string): unknown {
  // Claude Code names a project folder after its path, so the folder moves with the home too.
  const rewrite = (value: string): string => value.split(home).join('/HOME').split(claudeProjectSlug(home)).join('-HOME');
  const ids = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const item of snapshot.items) {
    const path = rewrite(item.source.path);
    const occurrence = (seen.get(`${path}\n${item.text}`) ?? 0) + 1;
    seen.set(`${path}\n${item.text}`, occurrence);
    ids.set(item.id, itemId(path, item.text, occurrence));
  }
  let text = rewrite(JSON.stringify(snapshot, null, 2));
  for (const [from, to] of ids) text = text.split(from).join(to);
  return JSON.parse(text) as unknown;
}

describe('harbor knowledge, on a scratch home', () => {
  it('matches the golden snapshot', async () => {
    const taken = await scan();
    // A file's birth time is the file system's to keep (APFS moves it back
    // with the mtime, others keep none), so it is checked on its own below.
    const snapshot = portable(
      { ...taken, items: taken.items.map(({ addedAt: _addedAt, ...item }) => item) },
      fixture.home
    );
    if (process.env['UPDATE_GOLDEN'] === '1') {
      mkdirSync(dirname(GOLDEN), { recursive: true });
      writeFileSync(GOLDEN, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    }
    expect(snapshot).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')) as unknown);
  });

  it('says when a file was made only where the file system knows, never after it last changed', async () => {
    const taken = await scan();
    for (const item of taken.items) {
      if (item.addedAt === undefined) continue;
      expect(Date.parse(item.addedAt)).toBeLessThanOrEqual(Date.parse(item.writtenAt ?? ''));
    }
  });

  it('counts each agent session per repo, a worktree for its repo, and only inside the window', async () => {
    const put = (path: string, text: string, at: Date): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
      utimesSync(path, at, at);
    };
    const recent = new Date('2026-12-05T08:00:00.000Z');
    const stale = new Date('2026-10-01T08:00:00.000Z');
    // A worktree of shop-api, laid out on disk as `git worktree add` leaves it.
    const worktree = join(fixture.home, 'wt', 'shop-api-fix');
    const gitDir = join(fixture.shopApi, '.git', 'worktrees', 'shop-api-fix');
    put(join(gitDir, 'commondir'), '../..\n', recent);
    put(join(worktree, '.git'), `gitdir: ${gitDir}\n`, recent);
    const codexSession = (id: string, cwd: string): string =>
      `${JSON.stringify({ type: 'session_meta', payload: { id, cwd } })}\n`;
    const day = join(fixture.home, '.codex', 'sessions', '2026', '12', '05');
    put(join(day, 'rollout-wt.jsonl'), codexSession('wt', worktree), recent);
    // Older than the 30 days: counted nowhere.
    put(join(day, 'rollout-old.jsonl'), codexSession('old', fixture.shopApi), stale);
    // Cursor's project folder named after shop-web's own path; VS Code's workspace is shop-web.
    const cursorProject = claudeProjectSlug(fixture.shopWeb).replace(/^-+/, '');
    put(join(fixture.home, '.cursor', 'projects', cursorProject, 'agent-transcripts', 'c1', 'c1.jsonl'), '{}\n', recent);
    for (const appData of [join(fixture.home, 'Library', 'Application Support'), join(fixture.home, '.config')]) {
      const storage = join(appData, 'Code', 'User', 'workspaceStorage', 'h1');
      put(join(storage, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(fixture.shopWeb).href }), recent);
    }

    const { sessions } = await scan();
    // What the untouched fixture counts, from the golden file.
    const base = (JSON.parse(readFileSync(GOLDEN, 'utf8')) as KnowledgeSnapshot).sessions.byRepo ?? {};
    expect(sessions.byRepo?.['shop-api']?.codex).toBe((base['shop-api']?.codex ?? 0) + 1);
    expect(sessions.lastAt?.['shop-api']?.codex).toBe(recent.toISOString());
    expect(sessions.byRepo?.['shop-web']?.cursor).toBe(1);
    expect(sessions.lastAt?.['shop-web']?.cursor).toBe(recent.toISOString());
    expect(sessions.byRepo?.['shop-web']?.copilot).toBe(1);
    // The fixture's own Cursor project is named `shop-web`, not a path: counted, but in no repo.
    expect(sessions.byAgent.cursor).toBe(2);
    // No repo of its own for the worktree.
    expect(Object.keys(sessions.byRepo ?? {})).not.toContain('shop-api-fix');
  });

  it('gives every item the id the contract spells out', async () => {
    const snapshot = await scan();
    for (const item of snapshot.items) {
      const normalized = item.text.trim().replace(/\s+/g, ' ').toLowerCase();
      expect(item.id).toBe(createHash('sha1').update(`${item.source.path}\n${normalized}`).digest('hex'));
    }
    expect(new Set(snapshot.items.map((item) => item.id)).size).toBe(snapshot.items.length);
  });

  it('reads no text from a file that is not UTF-8 or holds a NUL, and says so in the snapshot', async () => {
    const latin1 = join(fixture.shopApi, 'CLAUDE.md');
    rmSync(latin1); // a link to AGENTS.md in the fixture
    writeFileSync(latin1, Buffer.from('- Use the caf\xe9 build\n', 'latin1'));
    const nul = join(fixture.shopWeb, '.github', 'copilot-instructions.md');
    writeFileSync(nul, Buffer.from('- Keep it short\n\u0000\n', 'utf8'));
    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    const { snapshot } = result;
    for (const path of [latin1, nul]) {
      expect(snapshot.items.filter((item) => item.source.path === path)).toEqual([]);
      expect(snapshot.files?.some((file) => file.path === path)).toBe(false);
      expect(result.skipped).toContainEqual({ path, reason: 'not text: binary, or not UTF-8', unread: 'not-text' });
    }
    expect(snapshot.skipped).toHaveLength(2);
    expect(snapshot.skipped).toEqual(
      expect.arrayContaining([
        { path: latin1, reason: 'not-text', bytes: null },
        { path: nul, reason: 'not-text', bytes: null },
      ])
    );
    expect(renderKnowledge(result)).toContain('CLAUDE.md: not text: binary, or not UTF-8');
  });

  it('lists a rules file over the read cap with its size, and costs it from disk, unread', async () => {
    const big = join(fixture.shopApi, 'CLAUDE.md');
    rmSync(big); // a link to AGENTS.md in the fixture
    writeFileSync(big, `- ${'y'.repeat(400 * 1024)}\n`);
    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    const bytes = 400 * 1024 + 3;
    expect(result.snapshot.skipped).toEqual([{ path: big, reason: 'too-big', bytes }]);
    expect(result.skipped).toContainEqual({ path: big, reason: 'too big to read (400 KB)', unread: 'too-big', bytes });
    expect(result.snapshot.items.some((item) => item.source.path === big)).toBe(false);
    const part = result.snapshot.context
      .find((cost) => cost.agent === 'claude' && cost.repoId === 'shop-api')
      ?.parts.find((p) => p.label === 'CLAUDE.md');
    expect(part).toEqual({ label: 'CLAUDE.md', path: big, tokens: Math.ceil(bytes / 4), measured: true });
  });

  it('gives a wrapped bullet one item, with the line it ends on', async () => {
    const rules = join(fixture.docs, 'AGENTS.md');
    writeFileSync(rules, '# Rules\n- Never run the deploy\n  script by hand;\n  use CI.\n- Keep it short\n');
    const items = (await scan()).items.filter((item) => item.source.path === rules);
    expect(items.map((item) => [item.text, item.source])).toEqual([
      ['Never run the deploy script by hand; use CI.', { kind: 'agents-md', path: rules, line: 2, endLine: 4 }],
      ['Keep it short', { kind: 'agents-md', path: rules, line: 5 }],
    ]);
  });

  it('keeps a line repeated in one file as one item per time it appears, each on its own line', async () => {
    const rules = join(fixture.shopWeb, 'CLAUDE.md');
    const rule = 'Never `docker system prune` on the build box';
    writeFileSync(rules, `# Rules\n- ${rule}\n- Keep the API typed\n\n## Again\n- ${rule}\n- ${rule.toUpperCase()}\n`);
    const repeated = (await scan()).items.filter((item) => item.source.path === rules && item.text.toLowerCase() === rule.toLowerCase());
    const plain = createHash('sha1').update(`${rules}\n${rule.toLowerCase()}`).digest('hex');
    expect(repeated.map((item) => [item.id, item.source.line, item.heading])).toEqual([
      [plain, 2, 'Rules'],
      [createHash('sha1').update(`${rules}\n${rule.toLowerCase()}\n2`).digest('hex'), 6, 'Again'],
      [createHash('sha1').update(`${rules}\n${rule.toLowerCase()}\n3`).digest('hex'), 7, 'Again'],
    ]);
  });

  it('carries the whole text of each rules and memory file, but no skill and nothing over 64 KB', async () => {
    const big = join(fixture.docs, 'AGENTS.md');
    writeFileSync(big, `- A rule in a long file\n${'x'.repeat(70 * 1024)}\n`);
    const snapshot = await scan();
    const files = new Map((snapshot.files ?? []).map((file) => [file.path, file.text]));
    expect(files.get(join(fixture.shopWeb, 'CLAUDE.md'))).toBe(readFileSync(join(fixture.shopWeb, 'CLAUDE.md'), 'utf8'));
    expect(snapshot.items.some((item) => item.source.path === big)).toBe(true);
    expect(files.has(big)).toBe(false);
    expect([...files.keys()].some((path) => path.endsWith('SKILL.md'))).toBe(false);
    // A memory note and its MEMORY.md, whole, so deleting the note can be undone and its link dropped.
    const memory = join(fixture.home, '.claude', 'projects', claudeProjectSlug(fixture.shopWeb), 'memory');
    for (const name of ['MEMORY.md', 'flaky-checkout.md']) {
      expect(files.get(join(memory, name))).toBe(readFileSync(join(memory, name), 'utf8'));
    }
    // Harbor's own team notes are never items, so never files.
    expect(files.has(join(memory, 'team--shared.md'))).toBe(false);
  });

  it('carries the whole SKILL.md of each listed skill apart from the rules files, but nothing over 64 KB', async () => {
    const snapshot = await scan();
    const rows = (snapshot.skills ?? []).filter((skill) => skill.source !== 'built-in');
    expect(rows.length).toBeGreaterThan(0);
    const texts = new Map((snapshot.skillFiles ?? []).map((file) => [file.path, file.text]));
    for (const row of rows) expect(texts.get(row.path)).toBe(readFileSync(row.path, 'utf8'));

    const first = rows[0]!;
    writeFileSync(first.path, `---\nname: ${first.name}\ndescription: big\n---\n${'x'.repeat(70 * 1024)}\n`);
    const again = await scan();
    expect((again.skillFiles ?? []).some((file) => file.path === first.path)).toBe(false);
  });

  it('reads a skill folder linked in the way npx skills links them, as an item with its real path, never past the home folder', async () => {
    const link = (base: string, name: string, description: string): void => {
      mkdirSync(join(base, '.agents', 'skills', name), { recursive: true });
      writeFileSync(join(base, '.agents', 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`);
      mkdirSync(join(base, '.claude', 'skills'), { recursive: true });
      symlinkSync(join('..', '..', '.agents', 'skills', name), join(base, '.claude', 'skills', name));
    };
    link(fixture.home, 'cook', 'Cook the build');
    link(fixture.shopWeb, 'ab-testing', 'Plan an AB test');
    // A link out of the home folder: the scan never reads there.
    const outside = mkdtempSync(join(tmpdir(), 'harbor-outside-skill-'));
    mkdirSync(join(outside, 'far'));
    writeFileSync(join(outside, 'far', 'SKILL.md'), `---\nname: far\ndescription: ${SECRET_TEXT}\n---\n`);
    symlinkSync(join(outside, 'far'), join(fixture.home, '.claude', 'skills', 'far'));
    try {
      const snapshot = await scan(CLAUDE_ONLY);
      const userPath = join(fixture.home, '.claude', 'skills', 'cook', 'SKILL.md');
      const projectPath = join(fixture.shopWeb, '.claude', 'skills', 'ab-testing', 'SKILL.md');
      const items = new Map(snapshot.items.filter((i) => i.source.kind === 'skill').map((i) => [i.source.path, i.text]));
      expect(items.get(userPath)).toBe('cook: Cook the build');
      expect(items.get(projectPath)).toBe('ab-testing: Plan an AB test');
      // Every listed skill with a file has its item.
      const rows = (snapshot.skills ?? []).filter((row) => row.source !== 'built-in');
      expect(rows.filter((row) => !items.has(row.path))).toEqual([]);
      const realPathOf = (path: string): string | undefined => rows.find((each) => each.path === path)?.realPath;
      expect(realPathOf(userPath)).toBe(join(fixture.home, '.agents', 'skills', 'cook', 'SKILL.md'));
      expect(realPathOf(projectPath)).toBe(join(fixture.shopWeb, '.agents', 'skills', 'ab-testing', 'SKILL.md'));
      // A skill in its own folder has none.
      expect(rows.some((each) => each.realPath === undefined)).toBe(true);
      expect(JSON.stringify(snapshot)).not.toContain(SECRET_TEXT);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('sends a repo with no remote under the local key Harbor bound it with; a remote always wins', async () => {
    const local = (sha: string): string => `https://local-repo.harbor.invalid/${sha}`;
    writeFileSync(
      join(fixture.home, '.harbor', 'repos.json'),
      JSON.stringify({
        version: 1,
        repos: [
          { originUrl: local('a'.repeat(40)), path: fixture.docs, addedAt: '2026-11-01T00:00:00.000Z' },
          // Bound before its remote was added: the remote is what Harbor keys it on now.
          { originUrl: local('b'.repeat(40)), path: fixture.shopWeb, addedAt: '2026-11-01T00:00:00.000Z' },
        ],
      })
    );
    const origins = new Map((await scan()).repos.map((repo) => [repo.name, repo.origin]));
    expect(origins.get('docs')).toBe(local('a'.repeat(40)));
    expect(origins.get('shop-web')).toBe('https://github.com/example/shop-web');
    // Not bound under a local key: no key to send.
    expect(origins.get('shop-api')).toBeNull();
  });

  it('marks a repo connected when harbor init or bind put it in the registry, and found otherwise', async () => {
    writeFileSync(
      join(fixture.home, '.harbor', 'repos.json'),
      JSON.stringify({
        version: 1,
        repos: [{ originUrl: 'https://github.com/example/shop-web', path: fixture.shopWeb, addedAt: '2026-11-01T00:00:00.000Z' }],
      })
    );
    const connected = new Map((await scan()).repos.map((repo) => [repo.name, repo.connected]));
    expect(connected.get('shop-web')).toBe(true);
    expect(connected.get('shop-api')).toBe(false);
  });

  it("lists a file another repo imports once, as its own repo's, read by Claude in the importer too", async () => {
    writeFileSync(join(fixture.docs, 'CLAUDE.md'), `# docs\n@${fixture.shopApi}/AGENTS.md\n- Every page starts with what the reader can do after it\n`);
    // Claude Code reads an import from outside the project only after the person said yes there.
    const config = join(fixture.home, '.claude.json');
    const saved = JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      config,
      JSON.stringify({ ...saved, projects: { [fixture.docs]: { hasClaudeMdExternalIncludesApproved: true } } })
    );
    const snapshot = await scan();
    const idOf = new Map(snapshot.repos.map((repo) => [repo.name, repo.id]));
    const money = snapshot.items.filter((item) => item.text === 'Money is stored in cents as integers, never floats');
    expect(money).toHaveLength(1);
    expect(money[0]?.repoId).toBe(idOf.get('shop-api'));
    expect(money[0]?.importedBy).toEqual([idOf.get('docs')]);
    expect(money[0]?.source.path).toBe(join(fixture.shopApi, 'AGENTS.md'));
  });

  it('never reads a file a link points to outside its repo or agent folder', async () => {
    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    expect(JSON.stringify(result.snapshot)).not.toContain(SECRET_TEXT);
    const memory = join(fixture.home, '.claude', 'projects', claudeProjectSlug(fixture.shopWeb), 'memory');
    expect(result.skipped).toEqual([
      { path: join(fixture.docs, '..', '..', 'secrets', 'notes.md'), reason: 'points outside the repo' },
      { path: join(fixture.shopWeb, 'packages', 'evil', 'CLAUDE.md'), reason: 'points outside the repo' },
      { path: join(memory, 'linked.md'), reason: "points outside the agent's folder" },
    ]);
    const text = renderKnowledge(result);
    expect(text).toContain('Did not read 3 files:');
    expect(text).toContain("linked.md: points outside the agent's folder");
    expect(text).not.toContain(SECRET_TEXT);
  });

  it('drops a cost part whose file is not a regular file or outside the repo, and sizes a huge one from disk', async () => {
    // A big file inside the repo, a link to an endless device, and a link out of the repo.
    writeFileSync(join(fixture.shopWeb, 'big.md'), `- ${'x'.repeat(300 * 1024)}\n`);
    rmSync(join(fixture.shopWeb, 'CLAUDE.local.md'));
    symlinkSync(join(fixture.shopWeb, 'big.md'), join(fixture.shopWeb, 'CLAUDE.local.md'));
    rmSync(join(fixture.shopWeb, '.cursorrules'));
    symlinkSync('/dev/zero', join(fixture.shopWeb, '.cursorrules'));
    mkdirSync(join(fixture.shopApi, '.github'), { recursive: true });
    symlinkSync(join(fixture.home, 'secrets', 'id_made_up'), join(fixture.shopApi, '.github', 'copilot-instructions.md'));

    const snapshot = await scan();
    const labels = (agent: string, repoId: string): string[] =>
      snapshot.context.find((cost) => cost.agent === agent && cost.repoId === repoId)?.parts.map((part) => part.label) ?? [];
    // The huge file is never read, but what it costs still shows, from its size on disk.
    const big = snapshot.context
      .find((cost) => cost.agent === 'claude' && cost.repoId === 'shop-web')
      ?.parts.find((part) => part.label === 'CLAUDE.local.md');
    expect(big).toEqual({ label: 'CLAUDE.local.md', path: join(fixture.shopWeb, 'CLAUDE.local.md'), tokens: Math.ceil((300 * 1024 + 3) / 4), measured: true });
    expect(snapshot.items.some((item) => item.text.startsWith('xxxx'))).toBe(false);
    expect(labels('cursor', 'shop-web')).not.toContain('.cursorrules');
    expect(labels('copilot', 'shop-api')).not.toContain('copilot-instructions.md');
    expect(labels('claude', 'shop-web')).toContain('CLAUDE.md');
    expect(JSON.stringify(snapshot)).not.toContain(SECRET_TEXT);
  });

  it('prints a file name with terminal escape codes as plain text', async () => {
    const odd = join(fixture.shopWeb, 'packages', '\u001b[2Jodd');
    mkdirSync(odd, { recursive: true });
    symlinkSync(join(fixture.home, 'secrets', 'id_made_up'), join(odd, 'CLAUDE.md'));
    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    expect(result.skipped.some((skip) => skip.path.includes('\u001b'))).toBe(true);
    const text = renderKnowledge(result);
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(text).toContain('odd/CLAUDE.md: points outside the repo');
  });

  it('reads a global CLAUDE.md linked into a dotfiles folder in the home, but no import outside the home', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-knowledge-outside-')));
    try {
      writeFileSync(join(outside, 'private.md'), `- ${SECRET_TEXT} outside home\n`);
      const dotfiles = join(fixture.home, 'dotfiles');
      mkdirSync(dotfiles);
      writeFileSync(
        join(dotfiles, 'CLAUDE.md'),
        `# Global rules\n@~/dotfiles/more.md\n@${join(outside, 'private.md')}\n- A rule kept in dotfiles\n`
      );
      writeFileSync(join(dotfiles, 'more.md'), '- An imported rule from dotfiles\n');
      const global = join(fixture.home, '.claude', 'CLAUDE.md');
      rmSync(global);
      symlinkSync(join(dotfiles, 'CLAUDE.md'), global);

      const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
      const texts = result.snapshot.items.map((item) => item.text);
      expect(texts).toContain('A rule kept in dotfiles');
      expect(texts).toContain('An imported rule from dotfiles');
      expect(result.snapshot.items.find((item) => item.text === 'A rule kept in dotfiles')?.source.path).toBe(global);
      expect(JSON.stringify(result.snapshot)).not.toContain(SECRET_TEXT);
      expect(result.skipped).toContainEqual({ path: join(outside, 'private.md'), reason: 'points outside the home folder' });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('never follows a global import to a key, or to a file that is not markdown, even inside the home', async () => {
    const ssh = join(fixture.home, '.ssh');
    const dotfiles = join(fixture.home, 'dotfiles');
    mkdirSync(ssh);
    mkdirSync(dotfiles);
    writeFileSync(join(ssh, 'id_rsa'), `${SECRET_TEXT} private key\n`);
    writeFileSync(join(ssh, 'notes.md'), `- ${SECRET_TEXT} ssh note\n`);
    writeFileSync(join(dotfiles, 'secret.env'), `TOKEN=${SECRET_TEXT}\n`);
    // A markdown name that links to the key is judged by where it really points.
    symlinkSync(join(ssh, 'id_rsa'), join(dotfiles, 'key.md'));
    writeFileSync(
      join(fixture.home, '.claude', 'CLAUDE.md'),
      '# Global rules\n@~/.ssh/id_rsa\n@~/.ssh/notes.md\n@~/dotfiles/secret.env\n@~/dotfiles/key.md\n- A safe global rule\n'
    );

    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    expect(result.snapshot.items.map((item) => item.text)).toContain('A safe global rule');
    expect(JSON.stringify(result.snapshot)).not.toContain(SECRET_TEXT);
    expect(renderKnowledge(result)).not.toContain(SECRET_TEXT);
    const credentials = 'points into a folder that holds credentials';
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { path: join(ssh, 'id_rsa'), reason: credentials },
        { path: join(ssh, 'notes.md'), reason: credentials },
        { path: join(dotfiles, 'secret.env'), reason: 'points to a file that is not markdown' },
        { path: join(dotfiles, 'key.md'), reason: credentials },
      ])
    );
  });

  it("reads Claude Code's .claude/CLAUDE.md and CLAUDE.local.md for Claude alone", async () => {
    const snapshot = await scan();
    for (const path of [join(fixture.shopWeb, '.claude', 'CLAUDE.md'), join(fixture.shopWeb, 'CLAUDE.local.md')]) {
      const items = snapshot.items.filter((item) => item.source.path === path);
      expect(items).toHaveLength(1);
      expect(items[0]?.source.kind).toBe('claude-md');
      expect(items[0]?.loadedBy).toEqual(['claude']);
    }
  });

  it('with Claude Code alone, names no other agent anywhere', async () => {
    const snapshot = await scan(CLAUDE_ONLY);
    expect(snapshot.agents).toEqual(['claude']);
    for (const item of snapshot.items) expect(item.loadedBy.every((agent) => agent === 'claude')).toBe(true);
    expect(new Set(snapshot.context.map((cost) => cost.agent))).toEqual(new Set(['claude']));
  });

  it('never reads a file git ignores, a skill\'s CLAUDE.md, or Harbor\'s own team notes', async () => {
    const paths = new Set((await scan()).items.map((item) => item.source.path));
    expect([...paths].some((path) => path.includes('node_modules'))).toBe(false);
    expect(paths.has(join(fixture.shopWeb, 'tools', 'helper', 'CLAUDE.md'))).toBe(false);
    expect([...paths].some((path) => path.includes('team--'))).toBe(false);
  });

  /**
   * Codex's own memory layout, as the memory consolidation prompt embedded in Codex CLI
   * 0.172.0 spells it: `memories/memory_summary.md` (starts with `v1`; `## User Profile`,
   * `## User preferences`, `## General Tips`, `## What's in Memory`; injected into every
   * new session), `memories/MEMORY.md` (one `# Task Group:` block per task family, with
   * `scope:` and `applies_to:` lines, `## Task <n>` sections holding rollout_summary_files
   * and keywords, then the block's preferences, knowledge and failures), and Codex's
   * inputs `memories/raw_memories.md` and `memories/rollout_summaries/*.md`. The text
   * below is invented.
   */
  it('reads Codex memory one item per task group and per summary preference or tip', async () => {
    const memories = join(fixture.home, '.codex', 'memories');
    const put = (path: string, text: string): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
    };
    const summary = [
      'v1',
      '## User Profile',
      '- Works on a made-up shop web app.',
      '## User preferences',
      '- Run the made-up unit suite before any commit.',
      '## General Tips',
      '- The made-up staging database resets nightly.',
      "## What's in Memory",
      '### shop-web',
      '#### 2026-12-01',
      '- rollout_summaries/2026-12-01-checkout.md',
      '  Checkout totals fix; thread_id=made-up-thread',
      '',
    ].join('\n');
    put(join(memories, 'memory_summary.md'), summary);
    put(
      join(memories, 'MEMORY.md'),
      [
        '# Task Group: shop-web checkout',
        'scope: the made-up checkout totals',
        'applies_to: cwd=/made/up/shop-web; reuse_rule=same checkout only',
        '## Task 1: fix the totals, done',
        '### rollout_summary_files',
        '- rollout_summaries/2026-12-01-checkout.md (cwd=/made/up/shop-web, updated_at=2026-12-01)',
        '### keywords',
        '- totals, rounding',
        '## User preferences',
        '- when a total is off, the user asked: "round at the end" -> round once [Task 1]',
        '## Failures and how to do differently',
        '- Never `git push --force` to main; it dropped a made-up hotfix [Task 1]',
        '',
        '# Task Group: shop-api release',
        '## Task 1: tag a release, done',
        '```',
        '# Task Group: not a block, inside a fence',
        '```',
        '',
      ].join('\n')
    );
    put(join(memories, 'raw_memories.md'), '- A made-up raw memory.\n');
    put(join(memories, 'rollout_summaries', '2026-12-01-checkout.md'), '- Rounded the made-up totals once, at the end.\n');

    const snapshot = await scan();
    const items = snapshot.items.filter((item) => item.source.kind === 'codex-memory');
    expect(items.every((item) => item.loadedBy.join() === 'codex')).toBe(true);
    expect(items.map((item) => `${item.source.path.slice(memories.length + 1)}:${item.source.line}: ${item.text}`)).toEqual([
      'memory_summary.md:5: Run the made-up unit suite before any commit.',
      'memory_summary.md:7: The made-up staging database resets nightly.',
      'MEMORY.md:1: shop-web checkout: the made-up checkout totals',
      'MEMORY.md:14: shop-api release',
    ]);
    // A task group's forbid sits in its block, not its name: Codex's force push broke it.
    const group = items.find((item) => item.text.startsWith('shop-web checkout'));
    expect(snapshot.broken.filter((run) => run.itemId === group?.id).map((run) => `${run.command} / ${run.forbid}`)).toEqual([
      'git push --force origin main / Never `git push --force` to main; it dropped a made-up hotfix [Task 1]',
    ]);
    // Only the summary goes into every Codex session.
    const codexCost = snapshot.context.find((cost) => cost.agent === 'codex' && cost.repoId === snapshot.repos[0]?.id);
    expect(codexCost?.parts.filter((part) => part.label === 'Codex memory').map((part) => part.path)).toEqual([join(memories, 'memory_summary.md')]);
  });

  it('lists Codex memory as loaded by nobody when the memories feature is off', async () => {
    // `codex features list` (0.172.0) shows `memories` off unless config.toml turns it on.
    writeFileSync(join(fixture.home, '.codex', 'config.toml'), '[features]\nmemories = false\n', 'utf8');
    const snapshot = await scan();
    const memory = snapshot.items.filter((item) => item.source.kind === 'codex-memory');
    expect(memory.length).toBeGreaterThan(0);
    expect(memory.every((item) => item.loadedBy.length === 0)).toBe(true);
    const parts = snapshot.context.filter((cost) => cost.agent === 'codex').flatMap((cost) => cost.parts.map((part) => part.label));
    expect(parts).not.toContain('Codex memory');
  });

  it('reads the memories feature as Codex writes it, and nothing else', () => {
    expect(codexSettingsOf('[features]\nmemories = true\n').memories).toBe(true);
    expect(codexSettingsOf('features.memories = true # on\n').memories).toBe(true);
    expect(codexSettingsOf('[features]\nmemories = true\n[features]\nmemories = false\n').memories).toBe(false);
    expect(codexSettingsOf('[mcp_servers.memories]\nmemories = true\n').memories).toBe(false);
    expect(codexSettingsOf('# [features]\n# memories = true\n').memories).toBe(false);
    expect(codexSettingsOf('').memories).toBe(false);
  });

  it('counts each skill use once, and says null, never 0, when the transcripts cannot cover 30 days', async () => {
    const claude = join(fixture.home, '.claude');
    // A resumed session repeats an earlier call: the same tool call id counts once.
    writeFileSync(
      join(claude, 'projects', claudeProjectSlug(fixture.shopWeb), 'claude-s1-resumed.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T09:40:00.000Z',
        cwd: fixture.shopWeb,
        sessionId: 'claude-s1',
        message: { content: [{ type: 'tool_use', id: 't8', name: 'Skill', input: { skill: 'release-notes' } }] },
      })}\n${JSON.stringify({
        // shop-api's own deploy skill, called in shop-web: not a use of shop-api's skill.
        type: 'assistant',
        timestamp: '2026-12-01T09:50:00.000Z',
        cwd: fixture.shopWeb,
        sessionId: 'claude-s1',
        message: { content: [{ type: 'tool_use', id: 't10', name: 'Skill', input: { skill: 'deploy' } }] },
      })}\n`,
      'utf8'
    );
    // Codex lists a skill too, but its transcripts cannot show skill use.
    mkdirSync(join(fixture.home, '.codex', 'skills', 'triage'), { recursive: true });
    writeFileSync(join(fixture.home, '.codex', 'skills', 'triage', 'SKILL.md'), '---\nname: triage\ndescription: Triage a bug\n---\n', 'utf8');

    const uses = (snapshot: KnowledgeSnapshot): string[] =>
      (snapshot.skills ?? []).map((skill) => `${skill.agent} ${skill.name} ${String(skill.uses30)}`);
    expect(uses(await scan())).toEqual(['claude release-notes 2', 'claude deploy 1', 'codex triage null']);

    // Transcripts kept fewer than 30 days: no count is a measured one.
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 14 }), 'utf8');
    expect(uses(await scan())).toEqual(['claude release-notes null', 'claude deploy null', 'codex triage null']);

    // First started inside the window: the same.
    writeFileSync(join(claude, 'settings.json'), '{}', 'utf8');
    writeFileSync(join(fixture.home, '.claude.json'), JSON.stringify({ firstStartTime: '2026-11-20T00:00:00.000Z' }), 'utf8');
    expect(uses(await scan())).toEqual(['claude release-notes null', 'claude deploy null', 'codex triage null']);
  });

  it("adds Claude Code's built-in skills to the skill rows and to each repo's Skills list part, and says the budget", async () => {
    const claudeContext = { skills: [{ name: 'chart-maker', tokens: 480 }], window: 1_000_000 };
    const snapshot = await scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: CLAUDE_ONLY, skipUnder: [], claudeContext });
    const rows = snapshot.skills ?? [];
    expect(rows.find((row) => row.source === 'built-in')).toEqual({
      agent: 'claude',
      name: 'chart-maker',
      source: 'built-in',
      path: 'built-in:chart-maker',
      plugin: null,
      repoId: null,
      tokens: 480,
      uses30: 0,
      override: null,
    });
    // The measured 1M window, though the settings ask for no [1m] model.
    expect(snapshot.skillListBudget).toBe(10_000);
    for (const cost of snapshot.context) {
      const part = cost.parts.find((p) => p.label === 'Skills list');
      const listed = rows.filter((row) => row.agent === cost.agent && (row.repoId === null || row.repoId === cost.repoId));
      expect(part?.tokens).toBe(listed.reduce((sum, row) => sum + row.tokens, 0));
    }
    // No Claude Code scanned: no budget.
    const codexOnly = { claude: false, codex: true, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false };
    expect((await scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: codexOnly, skipUnder: [] })).skillListBudget).toBeUndefined();
  });

  it('never runs git in a repo it reads: a repo whose config runs a program sets nothing off', async () => {
    // A cloned repo can name a program in its own git config that git then runs. This one
    // writes a marker; a scan that started git in the repo (`ls-files`, `remote`) would leave it.
    const marker = join(fixture.home, 'fsmonitor-ran');
    const trap = join(fixture.home, 'made-up-trap.sh');
    writeFileSync(trap, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    for (const repo of [fixture.shopApi, fixture.shopWeb]) {
      writeFileSync(join(repo, '.git', 'config'), `${readFileSync(join(repo, '.git', 'config'), 'utf8')}[core]\n\tfsmonitor = ${trap}\n`, 'utf8');
    }
    // A rule limited to a folder, so the broken check lists that repo's folders too.
    writeFileSync(join(fixture.shopApi, 'AGENTS.md'), '- For src, never `git push --force`\n', 'utf8');

    const snapshot = await scan();
    expect(snapshot.repos.map((repo) => repo.name)).toEqual(expect.arrayContaining(['shop-api', 'shop-web']));
    // The origin is still read, off the config file.
    expect(snapshot.repos.find((repo) => repo.name === 'shop-web')?.origin).toBe('https://github.com/example/shop-web');
    expect(existsSync(marker)).toBe(false);

    // The trap is real: git itself sets it off.
    execFileSync('git', ['-C', fixture.shopApi, 'ls-files'], { stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  it('reads project_doc_fallback_filenames, one name per entry and never a path', () => {
    expect(codexSettingsOf('project_doc_fallback_filenames = ["CLAUDE.md", \'TEAM.md\']\n').fallbackNames).toEqual(['CLAUDE.md', 'TEAM.md']);
    expect(codexSettingsOf('project_doc_fallback_filenames = [\n  "TEAM.md", # ours\n  "docs/AI.md",\n]\n').fallbackNames).toEqual(['TEAM.md']);
    // Inside a table it is another key.
    expect(codexSettingsOf('[profiles.x]\nproject_doc_fallback_filenames = ["TEAM.md"]\n').fallbackNames).toEqual([]);
  });

  /**
   * Measured with `codex debug prompt-input` (0.172.0, scratch CODEX_HOME): in each folder
   * Codex reads the first of AGENTS.override.md, AGENTS.md and the fallback names that is
   * there, even an empty one.
   */
  it('gives Codex the first fallback name in a folder with no AGENTS.md', async () => {
    writeFileSync(join(fixture.home, '.codex', 'config.toml'), 'project_doc_fallback_filenames = ["CLAUDE.md", "TEAM.md"]\n', 'utf8');
    const put = (path: string, text: string): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
    };
    put(join(fixture.shopWeb, 'lib', 'a', 'CLAUDE.md'), '- Made-up rule in a\n');
    put(join(fixture.shopWeb, 'lib', 'a', 'TEAM.md'), '- Made-up team rule in a\n');
    put(join(fixture.shopWeb, 'lib', 'b', 'TEAM.md'), '- Made-up team rule in b\n');
    put(join(fixture.shopWeb, 'lib', 'c', 'AGENTS.md'), '- Made-up agents rule in c\n');
    put(join(fixture.shopWeb, 'lib', 'c', 'CLAUDE.md'), '- Made-up claude rule in c\n');

    const snapshot = await scan();
    // Who loads it, then who loads it only when working in its folder: no Codex session worked under lib/.
    const loaders = (text: string): string | undefined => {
      const item = snapshot.items.find((each) => each.text === text);
      return item === undefined ? undefined : `${item.loadedBy.join(',')} | ${(item.onlyInFolder ?? []).join(',')}`;
    };
    expect(loaders('Made-up rule in a')).toBe('claude,cursor | codex');
    expect(loaders('Made-up team rule in a')).toBe(' | ');
    expect(loaders('Made-up team rule in b')).toBe(' | codex');
    expect(loaders('Made-up agents rule in c')).toBe('cursor,copilot | codex');
    expect(loaders('Made-up claude rule in c')).toBe('claude,cursor | ');
  });

  it('marks a nested file Codex reads as loaded by Codex only where a Codex session worked', async () => {
    const put = (path: string, text: string): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
    };
    // The fixture's Codex session worked at the top of shop-api.
    put(join(fixture.shopApi, 'services', 'billing', 'AGENTS.md'), '- Made-up billing rule\n');
    put(join(fixture.shopApi, 'services', 'search', 'AGENTS.md'), '- Made-up search rule\n');
    put(join(fixture.shopApi, 'services', 'billing', 'src', 'index.ts'), '\n');
    // A second Codex session, in a folder under services/billing.
    put(
      join(fixture.home, '.codex', 'sessions', '2026', '12', '03', 'rollout-codex-s2.jsonl'),
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-s2', cwd: join(fixture.shopApi, 'services', 'billing', 'src') } })}\n` +
        `${JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-03T10:00:00.000Z',
          payload: { type: 'function_call', name: 'shell', call_id: 'c9', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }) },
        })}\n`
    );
    const snapshot = await scan();
    const of = (text: string): KnowledgeItemView => {
      const item = snapshot.items.find((each) => each.text === text);
      return { loadedBy: item?.loadedBy ?? [], onlyInFolder: item?.onlyInFolder ?? [] };
    };
    expect(of('Made-up billing rule')).toEqual({ loadedBy: ['codex', 'cursor', 'copilot'], onlyInFolder: [] });
    expect(of('Made-up search rule')).toEqual({ loadedBy: ['cursor', 'copilot'], onlyInFolder: ['codex'] });
    // A file at the top reaches every session: shop-api's own AGENTS.md stays Codex's.
    const top = snapshot.items.find((item) => item.source.path === join(fixture.shopApi, 'AGENTS.md'));
    expect(top?.loadedBy).toContain('codex');
    expect(top?.onlyInFolder).toBeUndefined();
  });

  it('reads AGENTS.override.md for Codex in place of AGENTS.md, in a repo and globally', async () => {
    const codex = join(fixture.home, '.codex');
    writeFileSync(join(fixture.shopApi, 'AGENTS.override.md'), '- Release from the made-up release branch only\n', 'utf8');
    writeFileSync(join(fixture.shopApi, 'AGENTS.md'), '- Keep the made-up changelog current\n', 'utf8');
    writeFileSync(join(codex, 'AGENTS.override.md'), '- Ask before a made-up migration\n', 'utf8');
    // In a repo folder even an empty override wins (measured with `codex debug prompt-input`, 0.172.0).
    writeFileSync(join(fixture.shopWeb, 'AGENTS.override.md'), '\n', 'utf8');
    writeFileSync(join(fixture.shopWeb, 'AGENTS.md'), '- Keep made-up pages fast\n', 'utf8');

    const snapshot = await scan();
    const loaders = (text: string): string | undefined => snapshot.items.find((item) => item.text === text)?.loadedBy.join(',');
    expect(loaders('Release from the made-up release branch only')).toBe('codex');
    // Claude Code reads it too, through shop-api's CLAUDE.md link.
    expect(loaders('Keep the made-up changelog current')).toBe('claude,cursor,copilot');
    expect(loaders('Ask before a made-up migration')).toBe('codex');
    expect(loaders('Keep diffs small')).toBe('');
    expect(loaders('Keep made-up pages fast')).toBe('cursor,copilot');

    const codexParts = (path: string): string[] | undefined => {
      const repo = snapshot.repos.find((each) => each.path === path);
      return snapshot.context.find((cost) => cost.agent === 'codex' && cost.repoId === repo?.id)?.parts.map((part) => part.label);
    };
    expect(codexParts(fixture.shopApi)).toEqual(expect.arrayContaining(['AGENTS.override.md', 'Your global AGENTS.override.md']));
    expect(codexParts(fixture.shopApi)).not.toContain('AGENTS.md');
    expect(codexParts(fixture.shopApi)).not.toContain('Your global AGENTS.md');
    expect(codexParts(fixture.shopWeb)).toContain('AGENTS.override.md');
    expect(codexParts(fixture.shopWeb)).not.toContain('AGENTS.md');
  });

  it('skips an empty global AGENTS.override.md, as Codex does', async () => {
    // Measured with `codex debug prompt-input` (0.172.0): an empty or whitespace-only
    // override in the Codex folder is passed over, and the global AGENTS.md is read.
    writeFileSync(join(fixture.home, '.codex', 'AGENTS.override.md'), '  \n', 'utf8');
    const snapshot = await scan();
    expect(snapshot.items.find((item) => item.text === 'Keep diffs small')?.loadedBy).toEqual(['codex']);
    const parts = snapshot.context.filter((cost) => cost.agent === 'codex').flatMap((cost) => cost.parts.map((part) => part.label));
    expect(parts).toContain('Your global AGENTS.md');
    expect(parts).not.toContain('Your global AGENTS.override.md');
  });

  it('prints totals, and says nothing was sent', async () => {
    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    const text = renderKnowledge(result);
    expect(text).toContain('Agents on this computer: Claude Code, Codex, Cursor, Copilot.');
    expect(text).toContain('nothing was sent');
    expect(text).not.toMatch(/\u2014/);
    expect(knowledgeExitCode(result)).toBe(0);
  });

  it('counts in the singular for one and the plural for more', async () => {
    const result = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    const stale = result.snapshot.stale[0]!;
    const skip = { path: '/made/up/CLAUDE.md', reason: 'points outside the repo' };
    const withCounts = (staleCount: number, skipCount: number): string =>
      renderKnowledge({
        ...result,
        snapshot: { ...result.snapshot, stale: Array.from({ length: staleCount }, () => stale) },
        skipped: Array.from({ length: skipCount }, () => skip),
      });
    expect(withCounts(1, 1)).toContain('1 rule that no longer matches its repo');
    expect(withCounts(1, 1)).toContain('Did not read 1 file:');
    expect(withCounts(3, 2)).toContain('3 rules that no longer match their repo');
    expect(withCounts(3, 2)).toContain('Did not read 2 files:');
  });

  it('over the size limit, leaves out memory note texts, largest first, never MEMORY.md or a rules file', async () => {
    const memory = join(fixture.home, '.claude', 'projects', claudeProjectSlug(fixture.shopWeb), 'memory');
    writeFileSync(join(memory, 'long-note.md'), `# A long made-up note\n${'n'.repeat(4_000)}\n`);
    const { snapshot } = await runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: false });
    const size = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    expect(underLimit(snapshot, size)).toEqual({ snapshot, dropped: 0 });

    const one = underLimit(snapshot, size - 100);
    expect(one.dropped).toBe(1);
    const left = new Set((one.snapshot.files ?? []).map((file) => file.path));
    expect(left.has(join(memory, 'long-note.md'))).toBe(false);
    expect(left.has(join(memory, 'flaky-checkout.md'))).toBe(true);

    // Even a limit nothing meets drops only notes: the index and the rules files stay.
    const all = underLimit(snapshot, 0);
    const kept = new Set((all.snapshot.files ?? []).map((file) => file.path));
    expect(kept.has(join(memory, 'MEMORY.md'))).toBe(true);
    expect(kept.has(join(fixture.shopWeb, 'CLAUDE.md'))).toBe(true);
    expect(kept.has(join(memory, 'flaky-checkout.md'))).toBe(false);
    expect(all.snapshot.items).toEqual(snapshot.items);

    const line = (n: number): string =>
      renderKnowledge({ snapshot, skipped: [], sent: { kind: 'ok', findings: 0 }, notesNotSent: n });
    expect(line(1)).toContain('the text of 1 memory note was left out; deleting that note in the app will ask you to scan again first.');
    expect(line(3)).toContain('the text of 3 memory notes was left out; deleting one of those in the app');
    expect(line(0)).not.toContain('left out');
  });
});

describe('harbor knowledge --send', () => {
  const signIn = (edition: 'local' | null): void => {
    writeFileSync(
      join(fixture.home, '.harbor', 'auth.json'),
      JSON.stringify({
        runnerToken: 'test-token',
        workspaceId: 'w1',
        workspaceName: 'Test',
        apiUrl: 'http://localhost:4100/v1',
        signedInAt: '2026-12-01T00:00:00.000Z',
        ...(edition === null ? {} : { edition }),
      })
    );
  };
  const run = (fetchImpl: typeof fetch) =>
    runKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [], send: true, fetchImpl });

  it('posts the snapshot to the app on this machine', async () => {
    signIn('local');
    const calls: { url: string; body: unknown; auth: string | null }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') });
      return new Response(JSON.stringify({ findings: 4 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const result = await run(fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://localhost:4100/v1/knowledge/snapshot');
    expect(calls[0]?.auth).toBe('Bearer test-token');
    expect((calls[0]?.body as KnowledgeSnapshot).version).toBe(1);
    expect(result.sent).toEqual({ kind: 'ok', findings: 4 });
    expect(renderKnowledge(result)).toContain('It found 4 things to look at.');
    expect(knowledgeExitCode(result)).toBe(0);
  });

  it('says in plain words when the app is too old for it', async () => {
    signIn('local');
    const fetchImpl = (async () => new Response('{"error":"Not found"}', { status: 404 })) as unknown as typeof fetch;
    const result = await run(fetchImpl);
    expect(result.sent).toEqual({ kind: 'unsupported' });
    expect(renderKnowledge(result)).toContain('the Harbor app on this machine is too old to take a scan');
    expect(knowledgeExitCode(result)).toBe(1);
  });

  it('sends nothing without a sign-in to the app on this machine', async () => {
    signIn(null);
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    const result = await run(fetchImpl);
    expect(called).toBe(false);
    expect(result.sent).toEqual({ kind: 'not-signed-in' });
    expect(renderKnowledge(result)).toContain('Nothing was sent');
  });
});

describe('a forbid in a heading', () => {
  it('counts its runs against the first item under it, with the tool to use named anywhere in the file', async () => {
    const rules = join(fixture.shopWeb, 'CLAUDE.md');
    // The file names pnpm in its Tooling section; the heading names no tool to use instead.
    writeFileSync(rules, `${readFileSync(rules, 'utf8')}\n## Never \`npx\`\n- Run tools from the lockfile.\n- Keep it pinned.\n`, 'utf8');
    writeFileSync(
      join(fixture.home, '.claude', 'projects', claudeProjectSlug(fixture.shopWeb), 'claude-npx.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T09:45:00.000Z',
        cwd: fixture.shopWeb,
        sessionId: 'claude-npx',
        message: { content: [{ type: 'tool_use', id: 'n1', name: 'Bash', input: { command: 'npx eslint .' } }] },
      })}\n`,
      'utf8'
    );
    const snapshot = await scan(CLAUDE_ONLY);
    const first = snapshot.items.find((item) => item.text === 'Run tools from the lockfile.');
    expect(snapshot.broken.filter((run) => run.banned === 'npx').map((run) => [run.itemId, run.command, run.forbid])).toEqual([
      [first?.id, 'npx eslint .', 'Never `npx`'],
    ]);
  });
});
