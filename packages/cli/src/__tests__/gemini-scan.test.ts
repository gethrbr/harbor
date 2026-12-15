import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scanKnowledge } from '../knowledge/scan.js';

const SCAN_AT = new Date('2026-12-08T09:00:00.000Z');
const GEMINI_ONLY = { claude: false, codex: false, cursor: false, copilot: false, gemini: true, opencode: false, antigravity: false } as const;

let home: string;

beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'harbor-gemini-scan-')));
  mkdirSync(join(home, '.gemini', 'skills', 'deploy'), { recursive: true });
  writeFileSync(
    join(home, '.gemini', 'GEMINI.md'),
    '# Rules\n\n- Always run the linter before a commit.\n\n## Gemini Added Memories\n- The staging database is read-only.\n'
  );
  writeFileSync(
    join(home, '.gemini', 'skills', 'deploy', 'SKILL.md'),
    '---\nname: deploy\ndescription: Ship the app to staging.\n---\nRun the deploy script.\n'
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('the scan, on a Mac with Gemini CLI', () => {
  it('lists the global GEMINI.md, with its /memory notes, as loaded by Gemini', async () => {
    const snapshot = await scanKnowledge({ home, env: {}, now: SCAN_AT, agents: GEMINI_ONLY, skipUnder: [] });
    const path = join(home, '.gemini', 'GEMINI.md');
    const items = snapshot.items.filter((item) => item.source.path === path);
    expect(items.map((item) => item.text)).toEqual(
      expect.arrayContaining([expect.stringContaining('linter'), expect.stringContaining('read-only')])
    );
    for (const item of items) {
      expect(item.source.kind).toBe('gemini-md');
      expect(item.loadedBy).toEqual(['gemini']);
      expect(item.repoId).toBeNull();
    }
  });

  it('lists a skill in ~/.gemini/skills as Gemini\'s', async () => {
    const snapshot = await scanKnowledge({ home, env: {}, now: SCAN_AT, agents: GEMINI_ONLY, skipUnder: [] });
    const path = join(home, '.gemini', 'skills', 'deploy', 'SKILL.md');
    const skill = snapshot.items.find((item) => item.source.kind === 'skill' && item.source.path === path);
    expect(skill?.loadedBy).toEqual(['gemini']);
  });

  it('follows GEMINI_CLI_HOME, from the scan\'s own env, to the folder Gemini really reads', async () => {
    const elsewhere = join(home, 'dotfiles');
    mkdirSync(join(elsewhere, '.gemini'), { recursive: true });
    writeFileSync(join(elsewhere, '.gemini', 'GEMINI.md'), '- Use pnpm, never npm.\n');
    const env = { GEMINI_CLI_HOME: elsewhere };
    const snapshot = await scanKnowledge({ home, env, now: SCAN_AT, agents: GEMINI_ONLY, skipUnder: [] });
    const paths = snapshot.items.map((item) => item.source.path);
    expect(paths).toContain(join(elsewhere, '.gemini', 'GEMINI.md'));
    expect(paths).not.toContain(join(home, '.gemini', 'GEMINI.md'));
  });

  it('skips a GEMINI_CLI_HOME outside the home folder, as every global file is', async () => {
    const outside = realpathSync(await mkdtemp(join(tmpdir(), 'harbor-gemini-scan-outside-')));
    try {
      mkdirSync(join(outside, '.gemini'), { recursive: true });
      writeFileSync(join(outside, '.gemini', 'GEMINI.md'), '- Use pnpm, never npm.\n');
      const snapshot = await scanKnowledge({ home, env: { GEMINI_CLI_HOME: outside }, now: SCAN_AT, agents: GEMINI_ONLY, skipUnder: [] });
      expect(snapshot.items.some((item) => item.source.path.startsWith(outside))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
