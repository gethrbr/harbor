// QA finding 24 and round 2: the skills card's one-key write into Claude Code settings,
// against settings files as people really keep them.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SkillSettingChange } from '../../knowledge/apply/changes.js';
import { planSetting, writeSetting } from '../../knowledge/apply/skill-settings.js';

let home: string;
let file: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(process.env['KM_QA_ROOT'] ?? tmpdir(), 'qa-skills-')));
  mkdirSync(join(home, '.claude'));
  file = join(home, '.claude', 'settings.json');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const off = (before: SkillSettingChange['before'] = null): SkillSettingChange => ({
  type: 'skill-setting',
  path: file,
  skill: 'release-notes',
  value: 'off',
  before,
});

async function apply(change: SkillSettingChange): Promise<void> {
  await writeSetting(await planSetting(change, home), home);
}

describe('settings files Harbor must refuse', () => {
  it('a file with comments is refused and left byte for byte', async () => {
    const text = '{\n  // my settings\n  "model": "opus"\n}\n';
    writeFileSync(file, text);
    await expect(apply(off())).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('a file with a trailing comma is refused and left byte for byte', async () => {
    const text = '{\n  "model": "opus",\n}\n';
    writeFileSync(file, text);
    await expect(apply(off())).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('a symlinked settings.json is refused, and its target untouched', async () => {
    const target = join(home, 'dotfiles-settings.json');
    writeFileSync(target, '{}\n');
    symlinkSync(target, file);
    await expect(apply(off())).rejects.toThrow();
    expect(readFileSync(target, 'utf8')).toBe('{}\n');
  });

  it('a settings.json over 1 MB is refused rather than read and rewritten', async () => {
    writeFileSync(file, JSON.stringify({ big: 'x'.repeat(2 * 1024 * 1024) }));
    await expect(apply(off())).rejects.toThrow();
  });

  it('a settings.local.json outside any project Harbor scanned is refused', async () => {
    const stray = join(home, 'Downloads', 'x', '.claude');
    mkdirSync(stray, { recursive: true });
    await expect(apply({ ...off(), path: join(stray, 'settings.local.json') })).rejects.toThrow();
  });
});

describe('what a write keeps', () => {
  it('adds skillOverrides when it is missing, and keeps every other key in its place', async () => {
    writeFileSync(file, '{\n  "z": 1,\n  "a": { "b": true },\n  "model": "opus"\n}\n');
    await apply(off());
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(['z', 'a', 'model', 'skillOverrides']);
    expect(data['skillOverrides']).toEqual({ 'release-notes': 'off' });
  });

  it('keeps the file mode the person set', async () => {
    writeFileSync(file, '{}\n', { mode: 0o644 });
    await apply(off());
    expect(lstatSync(file).mode & 0o777).toBe(0o644);
  });

  it('keeps a 4-space indented file 4-space indented', async () => {
    writeFileSync(file, '{\n    "model": "opus"\n}\n');
    await apply(off());
    expect(readFileSync(file, 'utf8')).toContain('\n    "model": "opus"');
  });

  it('keeps a number too big for a double exactly as written', async () => {
    writeFileSync(file, '{\n  "id": 12345678901234567890\n}\n');
    await apply(off());
    expect(readFileSync(file, 'utf8')).toContain('12345678901234567890');
  });

  it('keeps numeric-looking keys in their place', async () => {
    writeFileSync(file, '{\n  "model": "opus",\n  "2024": "note"\n}\n');
    await apply(off());
    const keys = Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object);
    expect(readFileSync(file, 'utf8').indexOf('"model"')).toBeLessThan(readFileSync(file, 'utf8').indexOf('"2024"'));
    expect(keys).toContain('2024');
  });

  it('a skill named __proto__ is refused or written as a real key, never silently dropped', async () => {
    writeFileSync(file, '{}\n');
    const change = { ...off(), skill: '__proto__' };
    let refused = false;
    await apply(change).catch(() => {
      refused = true;
    });
    if (!refused) expect(readFileSync(file, 'utf8')).toContain('"__proto__": "off"');
  });
});
