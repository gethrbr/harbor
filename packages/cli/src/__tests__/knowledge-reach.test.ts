// What the scan tells the checks about what an agent reads and cuts: which AGENTS.md
// Claude Code reads, Codex's AGENTS.md budget (`project_doc_max_bytes`) and the Claude
// Code skills listed by name only.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { indexCost } from '../context-budget.js';
import { CODEX_DOC_MAX_BYTES, codexSettingsOf } from '../knowledge/codex-config.js';
import { claudeReadsAgentsMd } from '../knowledge/loads.js';
import { scanKnowledge } from '../knowledge/scan.js';
import { SCAN_AT, buildKnowledgeHome, type KnowledgeHome } from './helpers/knowledge-home.js';

const ALL = { claude: true, codex: true, cursor: true, copilot: true, gemini: false, opencode: false, antigravity: false } as const;
const NO_CODEX = { claude: true, codex: false, cursor: true, copilot: true, gemini: false, opencode: false, antigravity: false } as const;

let fixture: KnowledgeHome;
let savedHarborHome: string | undefined;

beforeEach(() => {
  fixture = buildKnowledgeHome();
  savedHarborHome = process.env['HARBOR_HOME'];
  process.env['HARBOR_HOME'] = join(fixture.home, '.harbor');
});

afterEach(() => {
  if (savedHarborHome === undefined) delete process.env['HARBOR_HOME'];
  else process.env['HARBOR_HOME'] = savedHarborHome;
  rmSync(fixture.home, { recursive: true, force: true });
});

describe('which AGENTS.md Claude Code reads', () => {
  it('reads one only when no CLAUDE.md is in its folder or above', () => {
    const files = (...paths: string[]): Set<string> => new Set(paths);
    expect(claudeReadsAgentsMd('AGENTS.md', files('AGENTS.md'))).toBe(true);
    expect(claudeReadsAgentsMd('AGENTS.md', files('AGENTS.md', 'CLAUDE.md'))).toBe(false);
    expect(claudeReadsAgentsMd('AGENTS.md', files('AGENTS.md', '.claude/CLAUDE.md'))).toBe(false);
    expect(claudeReadsAgentsMd('AGENTS.md', files('AGENTS.md', 'CLAUDE.local.md'))).toBe(false);
    expect(claudeReadsAgentsMd('web/AGENTS.md', files('web/AGENTS.md', 'CLAUDE.md'))).toBe(false);
    expect(claudeReadsAgentsMd('web/AGENTS.md', files('web/AGENTS.md', 'web/CLAUDE.md'))).toBe(false);
    // A CLAUDE.md in a sibling or lower folder does not count.
    expect(claudeReadsAgentsMd('web/AGENTS.md', files('web/AGENTS.md', 'api/CLAUDE.md', 'web/x/CLAUDE.md'))).toBe(true);
    // Only the name AGENTS.md.
    expect(claudeReadsAgentsMd('AGENTS.override.md', files('AGENTS.override.md'))).toBe(false);
  });

  it('the scan gives Claude a repo AGENTS.md with no CLAUDE.md above it, and nothing else', async () => {
    const { docs, shopWeb } = fixture;
    rmSync(join(docs, 'CLAUDE.md'));
    writeFileSync(join(docs, 'AGENTS.md'), '# Docs\n- Link every page from the index\n');
    mkdirSync(join(shopWeb, 'api'), { recursive: true });
    writeFileSync(join(shopWeb, 'api', 'AGENTS.md'), '- Return JSON errors\n');
    const snapshot = await scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [] });
    const readers = (path: string): string[] =>
      [...new Set(snapshot.items.filter((i) => i.source.path === path).flatMap((i) => i.loadedBy))].sort();
    expect(readers(join(docs, 'AGENTS.md'))).toEqual(['claude', 'codex', 'copilot', 'cursor']);
    // shop-web has a CLAUDE.md at its root: its AGENTS.md files are not Claude's.
    expect(readers(join(shopWeb, 'AGENTS.md'))).not.toContain('claude');
    expect(snapshot.items.filter((i) => i.source.path === join(shopWeb, 'api', 'AGENTS.md')).every((i) => !i.loadedBy.includes('claude'))).toBe(true);
    // Codex's own global AGENTS.md stays Codex's.
    expect(readers(join(fixture.home, '.codex', 'AGENTS.md'))).toEqual(['codex']);
  });
});

describe("Codex's project_doc_max_bytes", () => {
  it('is 32768 unless config.toml sets a whole number', () => {
    expect(CODEX_DOC_MAX_BYTES).toBe(32_768);
    expect(codexSettingsOf('').docMaxBytes).toBe(32_768);
    expect(codexSettingsOf('project_doc_max_bytes = 65536\n').docMaxBytes).toBe(65_536);
    expect(codexSettingsOf('project_doc_max_bytes = 65_536 # bigger\n').docMaxBytes).toBe(65_536);
    expect(codexSettingsOf('project_doc_max_bytes = 0\n').docMaxBytes).toBe(0);
    // A table's own key, or a value that is not a plain number, leaves Codex's default.
    expect(codexSettingsOf('[profiles.x]\nproject_doc_max_bytes = 10\n').docMaxBytes).toBe(32_768);
    expect(codexSettingsOf('project_doc_max_bytes = "big"\n').docMaxBytes).toBe(32_768);
    expect(codexSettingsOf('project_doc_max_bytes = -5\n').docMaxBytes).toBe(32_768);
  });

  it('goes in the snapshot from config.toml, only when Codex is on the Mac', async () => {
    // A top-level key: it goes before the file's first table.
    const config = join(fixture.home, '.codex', 'config.toml');
    writeFileSync(config, `project_doc_max_bytes = 4096\n${readFileSync(config, 'utf8')}`);
    const scan = (agents: typeof ALL | typeof NO_CODEX) =>
      scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents, skipUnder: [] });
    expect((await scan(ALL)).codexDocMaxBytes).toBe(4096);
    expect((await scan(NO_CODEX)).codexDocMaxBytes).toBeUndefined();
  });
});

describe('Claude Code skills listed by name only', () => {
  it('marks each skill whose description the list budget dropped, and only those', async () => {
    const skills = join(fixture.home, '.claude', 'skills');
    for (let n = 0; n < 30; n += 1) {
      const name = `long-${String(n).padStart(2, '0')}`;
      mkdirSync(join(skills, name), { recursive: true });
      writeFileSync(join(skills, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${'Does a thing well. '.repeat(40)}\n---\n\n# ${name}\n`);
    }
    const snapshot = await scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [] });
    const claude = (snapshot.skills ?? []).filter((s) => s.agent === 'claude');
    const cut = claude.filter((s) => s.descriptionCut === true);
    expect(cut.length).toBeGreaterThan(0);
    // A cut row costs its name alone; every other row keeps its description.
    for (const row of cut) expect(row.tokens).toBe(indexCost(row.name, ''));
    expect(claude.some((s) => s.name.startsWith('long-') && s.descriptionCut === undefined)).toBe(true);
    // Codex and Cursor list every description: never marked.
    expect((snapshot.skills ?? []).filter((s) => s.agent !== 'claude' && s.descriptionCut !== undefined)).toEqual([]);
  });
});
