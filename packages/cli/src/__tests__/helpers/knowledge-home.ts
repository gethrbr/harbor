// A made-up Mac for the knowledge scanner's tests: three repos, all four agents'
// files, and a month of transcripts. Every name, path and rule here is invented.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Every file's mtime, so `writtenAt` is the same on every run. */
export const WRITTEN_AT = new Date('2026-11-20T10:00:00.000Z');
/** Transcripts are a few days before the scan. */
const SESSION_AT = new Date('2026-12-01T10:00:00.000Z');
/** Text in files outside every repo that links point to; it must never reach a snapshot. */
export const SECRET_TEXT = 'MADE-UP-SECRET-7f3a';
/** When the golden scan is taken. */
export const SCAN_AT = new Date('2026-12-06T09:00:00.000Z');

export interface KnowledgeHome {
  readonly home: string;
  readonly shopWeb: string;
  readonly shopApi: string;
  readonly docs: string;
}

function put(path: string, text: string, at: Date = WRITTEN_AT): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  utimesSync(path, at, at);
}

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
}

function jsonl(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

/** Claude Code's project folder name for a cwd. */
const slug = (path: string): string => path.replace(/[^A-Za-z0-9]/g, '-');

function claudeTurn(cwd: string, session: string, branch: string, at: string, id: string, command: string): unknown {
  return {
    type: 'assistant',
    timestamp: at,
    cwd,
    sessionId: session,
    gitBranch: branch,
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  };
}

export function buildKnowledgeHome(): KnowledgeHome {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-knowledge-home-')));
  const code = join(home, 'code');
  const shopWeb = join(code, 'shop-web');
  const shopApi = join(code, 'shop-api');
  const docs = join(code, 'docs');

  // shop-web: every kind of rules file, a stale Node version and a missing path.
  gitInit(shopWeb);
  execFileSync('git', ['-C', shopWeb, 'remote', 'add', 'origin', 'git@github.com:example/shop-web.git'], { stdio: 'ignore' });
  put(join(shopWeb, '.gitignore'), 'node_modules/\n');
  put(
    join(shopWeb, 'CLAUDE.md'),
    [
      '# shop-web',
      '',
      '## Tooling',
      '- Use pnpm. Never run npm install in this repo.',
      '- Env vars live in .env.local, copied from .env.example',
      '',
      '## Code',
      '- The web app talks to the API only through `lib/api.ts`',
      '- Old pages live in `lib/legacy-pages.tsx`',
      '- Branch names start with feat/, fix/ or chore/',
      '',
      '```bash',
      'pnpm install',
      '```',
      '',
      '| Command | What it does |',
      '|---|---|',
      '| pnpm test | runs vitest |',
      '',
    ].join('\n')
  );
  put(join(shopWeb, 'AGENTS.md'), '# Setup\n\nNode 20 is the supported runtime.\n\n# Checks\n- Run pnpm typecheck before a commit\n');
  put(join(shopWeb, '.nvmrc'), 'v24\n');
  put(join(shopWeb, 'package.json'), JSON.stringify({ name: 'shop-web', private: true, engines: { node: '>=24' } }));
  put(join(shopWeb, 'lib', 'api.ts'), 'export {};\n');
  put(join(shopWeb, '.cursor', 'rules', 'tooling.mdc'), '---\ndescription: Tooling\nalwaysApply: true\n---\n- Always use pnpm for installs\n');
  put(join(shopWeb, '.cursorrules'), 'Prefer small components.\n');
  put(join(shopWeb, '.github', 'copilot-instructions.md'), '# Copilot instructions\n- Write TypeScript, never plain JavaScript\n');
  put(join(shopWeb, '.github', 'instructions', 'tests.instructions.md'), '---\napplyTo: "**/*.test.ts"\n---\n- Tests use vitest\n');
  put(join(shopWeb, 'GEMINI.md'), '- Keep answers short\n');
  put(join(shopWeb, '.windsurfrules'), '- Run the linter before a commit\n');
  // Ignored by git, so never read.
  put(join(shopWeb, 'node_modules', 'some-lib', 'CLAUDE.md'), '- A vendored rule\n');
  // Part of a skill, so not the repo's rules.
  put(join(shopWeb, 'tools', 'helper', 'SKILL.md'), '---\nname: helper\n---\n');
  put(join(shopWeb, 'tools', 'helper', 'CLAUDE.md'), '- A skill rule\n');
  // Claude Code's own two: read for Claude alone.
  put(join(shopWeb, '.claude', 'CLAUDE.md'), '- Keep pull requests under 400 lines\n');
  put(join(shopWeb, 'CLAUDE.local.md'), '- My test card is the made-up 4242 one\n');
  // A cloned repo's rules file that links to a private file elsewhere on the Mac: never read.
  put(join(home, 'secrets', 'id_made_up'), `${SECRET_TEXT} key\n`);
  mkdirSync(join(shopWeb, 'packages', 'evil'), { recursive: true });
  symlinkSync(join(home, 'secrets', 'id_made_up'), join(shopWeb, 'packages', 'evil', 'CLAUDE.md'));

  // shop-api: CLAUDE.md is a link to AGENTS.md, and a repo skill.
  gitInit(shopApi);
  put(
    join(shopApi, 'AGENTS.md'),
    '# Safety\n- Never `git push --force` to main\n- Money is stored in cents as integers, never floats\n'
  );
  symlinkSync('AGENTS.md', join(shopApi, 'CLAUDE.md'));
  put(
    join(shopApi, '.claude', 'skills', 'deploy', 'SKILL.md'),
    '---\nname: deploy\ndescription: Deploy the API to staging\n---\n\n# deploy\n'
  );

  // docs: only Harbor knows it (no transcripts), and its CLAUDE.md imports another file.
  gitInit(docs);
  // The second import leaves the repo for a private note, so it is never read.
  put(join(docs, 'CLAUDE.md'), '# docs\n@style.md\n@../../secrets/notes.md\n- Every page starts with what the reader can do after it\n');
  put(join(home, 'secrets', 'notes.md'), `- ${SECRET_TEXT} note\n`);
  put(join(docs, 'style.md'), '# Style\n- Write in plain words; one idea per sentence\n');
  put(
    join(home, '.harbor', 'repos.json'),
    JSON.stringify({ version: 1, repos: [{ originUrl: 'github.com/example/docs', path: docs, addedAt: '2026-11-01T00:00:00.000Z' }] })
  );

  // Claude Code: global file, memory, a skill, MCP, transcripts.
  const claude = join(home, '.claude');
  put(join(claude, 'CLAUDE.md'), '# Global rules\n- Never use the any type\n- Explain significant changes briefly\n');
  const memory = join(claude, 'projects', slug(shopWeb), 'memory');
  put(join(memory, 'MEMORY.md'), '# Memory\n- [Flaky checkout](flaky-checkout.md) - run it in band\n- Search cache is keyed by query and locale\n');
  put(
    join(memory, 'flaky-checkout.md'),
    [
      '---',
      'name: flaky-checkout',
      'description: Checkout test is flaky in parallel',
      '---',
      'Run it with --runInBand.',
      '',
      '- Back the fixture up first: `cp fixtures/cart.json /tmp/cart.json`.',
      '- Never `git clean` while it runs; the fixture is untracked.',
      '- See `docs/flaky-plan.md` for the plan.',
      '',
    ].join('\n')
  );
  put(join(memory, 'team--shared.md'), '- A rule Harbor wrote for the team\n');
  // A memory note that links out of the agent's folder: never read.
  symlinkSync(join(home, 'secrets', 'notes.md'), join(memory, 'linked.md'));
  put(
    join(claude, 'skills', 'release-notes', 'SKILL.md'),
    '---\nname: release-notes\ndescription: Write release notes from the merged PRs\n---\n\n# release-notes\n'
  );
  // First started well before the 30 days, so a skill's 0 uses is a measured 0.
  put(
    join(home, '.claude.json'),
    JSON.stringify({ firstStartTime: '2026-09-01T00:00:00.000Z', mcpServers: { tracker: { type: 'http', url: 'https://mcp.tracker.example/mcp' } } })
  );
  put(
    join(claude, 'projects', slug(shopWeb), 'claude-s1.jsonl'),
    jsonl([
      claudeTurn(shopWeb, 'claude-s1', 'fix/yearly-price', '2026-12-01T09:00:00.000Z', 't1', 'npm install stripe'),
      claudeTurn(shopWeb, 'claude-s1', 'fix/yearly-price', '2026-12-01T09:05:00.000Z', 't2', 'pnpm test'),
      claudeTurn(shopWeb, 'claude-s1', 'fix/yearly-price', '2026-12-01T09:10:00.000Z', 't3', 'npm i -D vitest'),
      // Outside shop-web, so shop-web's rule does not count it.
      claudeTurn(docs, 'claude-s1', 'main', '2026-12-01T09:20:00.000Z', 't4', 'npm install'),
      // The memory note forbids `git clean` in shop-web's project only, and only mentions `cp`.
      claudeTurn(shopWeb, 'claude-s1', 'fix/yearly-price', '2026-12-01T09:25:00.000Z', 't5', `cd ${shopWeb} && git clean`),
      claudeTurn(shopWeb, 'claude-s1', 'fix/yearly-price', '2026-12-01T09:26:00.000Z', 't6', 'cp fixtures/cart.json /tmp/cart.json'),
      claudeTurn(docs, 'claude-s1', 'main', '2026-12-01T09:30:00.000Z', 't7', 'git clean'),
      // Skill uses: Claude calls release-notes twice, and the person types /deploy once.
      ...['t8', 't9'].map((id, at) => ({
        type: 'assistant',
        timestamp: `2026-12-01T09:4${at}:00.000Z`,
        cwd: shopWeb,
        sessionId: 'claude-s1',
        message: { content: [{ type: 'tool_use', id, name: 'Skill', input: { skill: 'release-notes' } }] },
      })),
      {
        type: 'user',
        timestamp: '2026-12-01T09:45:00.000Z',
        uuid: 'claude-s1-u1',
        cwd: shopApi,
        sessionId: 'claude-s1',
        message: { role: 'user', content: '<command-message>deploy</command-message>\n<command-name>/deploy</command-name>' },
      },
    ]),
    SESSION_AT
  );

  // Codex: global AGENTS.md, a memory, an MCP server, a session in shop-api.
  const codex = join(home, '.codex');
  put(join(codex, 'AGENTS.md'), '# Codex\n- Keep diffs small\n');
  put(
    join(codex, 'memories', 'memory_summary.md'),
    'v1\n## User Profile\n- Builds a made-up shop.\n## User preferences\n- Stripe webhooks must be verified with the signing secret\n'
  );
  // Codex memory is off unless `[features] memories` is on.
  put(join(codex, 'config.toml'), '[features]\nmemories = true # made up\n\n[mcp_servers.tracker]\nurl = "https://mcp.tracker.example/mcp"\n');
  put(
    join(codex, 'sessions', '2026', '12', '02', 'rollout-codex-s1.jsonl'),
    jsonl([
      { type: 'session_meta', payload: { id: 'codex-s1', cwd: shopApi, git: { branch: 'chore/release' } } },
      {
        type: 'response_item',
        timestamp: '2026-12-02T10:00:00.000Z',
        payload: {
          type: 'function_call',
          name: 'shell',
          call_id: 'c1',
          arguments: JSON.stringify({ command: ['bash', '-lc', 'git push --force origin main'] }),
        },
      },
    ]),
    SESSION_AT
  );

  // Cursor and VS Code's agent mode: one session each, counted only.
  put(join(home, '.cursor', 'projects', 'shop-web', 'agent-transcripts', 'a1', 'a1.jsonl'), '{}\n', SESSION_AT);
  // VS Code's user folder is `~/Library/Application Support` on a Mac and `~/.config` on Linux.
  for (const appData of [join(home, 'Library', 'Application Support'), join(home, '.config')]) {
    put(join(appData, 'Code', 'User', 'workspaceStorage', 'h1', 'GitHub.copilot-chat', 'transcripts', 'v1.jsonl'), '{}\n', SESSION_AT);
  }

  return { home, shopWeb, shopApi, docs };
}
