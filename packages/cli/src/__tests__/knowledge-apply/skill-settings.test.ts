import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges, asFileChanges, findRecordFor, readRecords, undoRecord, type PlannedWrite } from '../../knowledge/apply/apply.js';
import type { SkillSettingChange } from '../../knowledge/apply/changes.js';
import { confirmQuestion, describeWrites } from '../../knowledge/apply/diff-text.js';
import { setScannedRepos, type PlannedSetting } from '../../knowledge/apply/skill-settings.js';

// Every test runs in a scratch HOME and HARBOR_HOME: the real ~/.claude is never read or written.
let scratch: string;
let home: string;
let userFile: string;
let projectFile: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-skill-')));
  home = join(scratch, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(scratch, 'repo', '.claude'), { recursive: true });
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  userFile = join(home, '.claude', 'settings.json');
  projectFile = join(scratch, 'repo', '.claude', 'settings.local.json');
  setScannedRepos([join(scratch, 'repo'), join(scratch, 'linked')]);
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  setScannedRepos([]);
  rmSync(scratch, { recursive: true, force: true });
});

const yes = async (): Promise<boolean> => true;

const setting = (path: string, value: SkillSettingChange['value'], before: SkillSettingChange['before'] = null): SkillSettingChange => ({
  type: 'skill-setting',
  path,
  skill: 'release-notes',
  value,
  before,
});

describe('a skill-setting change', () => {
  it('sets the one key, keeps every other key in its place, and undo writes before back', async () => {
    const original = '{\n    "model": "opus",\n    "skillOverrides": { "other": "off" },\n    "permissions": { "allow": [] }\n}\n';
    writeFileSync(userFile, original);
    let asked: { plan: readonly PlannedWrite[]; settings: readonly PlannedSetting[] } | null = null;
    const change = setting(userFile, 'off');
    const result = await applyFileChanges([change], async (plan, settings) => {
      asked = { plan, settings };
      return true;
    }, home);
    expect(result).toEqual({ ok: true });
    expect(asked!.plan).toEqual([]);
    // Only the one key's bytes change: the 4-space indent and the one-line objects stay.
    expect(readFileSync(userFile, 'utf8')).toBe(
      '{\n    "model": "opus",\n    "skillOverrides": { "other": "off", "release-notes": "off" },\n    "permissions": { "allow": [] }\n}\n'
    );

    const record = await findRecordFor([change, { type: 'none' }]);
    expect(record).not.toBeNull();
    expect(await undoRecord(record!, home)).toEqual({ ok: true });
    expect(readFileSync(userFile, 'utf8')).toBe(original);
  });

  it('removes the key for null and drops an empty skillOverrides', async () => {
    writeFileSync(userFile, JSON.stringify({ skillOverrides: { 'release-notes': 'off' }, model: 'opus' }));
    expect(await applyFileChanges([setting(userFile, null, 'off')], yes, home)).toEqual({ ok: true });
    expect(readFileSync(userFile, 'utf8')).toBe('{"model":"opus"}');
  });

  it('refuses, and asks for a new scan, when the value is not what the scan saw', async () => {
    writeFileSync(userFile, JSON.stringify({ skillOverrides: { 'release-notes': 'name-only' } }));
    let asked = false;
    const result = await applyFileChanges([setting(userFile, 'off', null)], async () => (asked = true), home);
    expect(asked).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.stale).toBe(true);
    expect(result.error).toBe(
      "The setting for the skill 'release-notes' in ~/.claude/settings.json changed since Harbor read it. Harbor scans again; try once more."
    );
    expect(JSON.parse(readFileSync(userFile, 'utf8'))).toEqual({ skillOverrides: { 'release-notes': 'name-only' } });
  });

  it('refuses a file that is not JSON', async () => {
    writeFileSync(userFile, '{ "model": "opus", }');
    const result = await applyFileChanges([setting(userFile, 'off')], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/is not valid JSON, so Harbor will not change it/);
    expect(readFileSync(userFile, 'utf8')).toBe('{ "model": "opus", }');
  });

  it('creates a missing settings.local.json, and undo removes it again', async () => {
    const change = setting(projectFile, 'off');
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    expect(readFileSync(projectFile, 'utf8')).toBe('{\n  "skillOverrides": {\n    "release-notes": "off"\n  }\n}\n');
    expect(await undoRecord((await findRecordFor([change]))!, home)).toEqual({ ok: true });
    expect(existsSync(projectFile)).toBe(false);
  });

  it('creates a missing user settings.json only when before is null', async () => {
    const stale = await applyFileChanges([setting(userFile, 'on', 'off')], yes, home);
    expect(stale.ok).toBe(false);
    expect(existsSync(userFile)).toBe(false);
    expect(await applyFileChanges([setting(userFile, 'off', null)], yes, home)).toEqual({ ok: true });
    expect(existsSync(userFile)).toBe(true);
  });

  it('writes only the two Claude Code settings files, never through a symlinked folder', async () => {
    const elsewhere = join(scratch, 'repo', 'settings.json');
    expect((await applyFileChanges([setting(elsewhere, 'off')], yes, home)).error).toMatch(/is not a Claude Code settings file/);
    expect((await applyFileChanges([setting(join(home, '.claude', 'settings.local.json'), 'off')], yes, home)).ok).toBe(false);

    const real = join(scratch, 'real');
    mkdirSync(join(real, '.claude'), { recursive: true });
    mkdirSync(join(scratch, 'linked'));
    symlinkSync(join(real, '.claude'), join(scratch, 'linked', '.claude'));
    const result = await applyFileChanges([setting(join(scratch, 'linked', '.claude', 'settings.local.json'), 'off')], yes, home);
    expect(result.error).toMatch(/points somewhere else on this computer/);
    expect(existsSync(join(real, '.claude', 'settings.local.json'))).toBe(false);
  });

  it('undo refuses when the person changed the value after Harbor set it', async () => {
    writeFileSync(userFile, '{}\n');
    await applyFileChanges([setting(userFile, 'off')], yes, home);
    writeFileSync(userFile, JSON.stringify({ skillOverrides: { 'release-notes': 'on' } }));
    const [record] = await readRecords();
    const result = await undoRecord(record!, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/was changed after Harbor set it/);
    expect(JSON.parse(readFileSync(userFile, 'utf8'))).toEqual({ skillOverrides: { 'release-notes': 'on' } });
  });

  it('writes nothing when the person says Cancel', async () => {
    writeFileSync(userFile, '{}\n');
    const result = await applyFileChanges([setting(userFile, 'off')], async () => false, home);
    expect(result).toEqual({ ok: false, cancelled: true, error: 'Nothing was changed: you chose Cancel.' });
    expect(readFileSync(userFile, 'utf8')).toBe('{}\n');
    expect(await readRecords()).toEqual([]);
  });
});

describe('the sheet and the IPC boundary', () => {
  it('says the setting in plain words, with the file it lives in', () => {
    const planned: PlannedSetting = {
      change: setting('/u/me/.claude/settings.json', 'off'),
      path: '/u/me/.claude/settings.json',
      exists: true,
      copy: null,
    };
    const sheet =
      "Claude Code: turn off the skill 'release-notes'\n    in ~/.claude/settings.json\n\nThis file is not in git. Harbor keeps a copy so you can undo.";
    expect(describeWrites([], '/u/me', [planned])).toEqual({ detail: sheet, full: sheet, cut: false });
    expect(confirmQuestion([], [planned])).toBe('Change this setting?');
    const nameOnly = { ...planned, change: setting(planned.path, 'name-only') };
    expect(describeWrites([], '/u/me', [nameOnly]).detail).toMatch(/^Claude Code: keep only the name of the skill 'release-notes'/);
  });

  it('keeps a well-formed skill-setting and refuses a bad value', () => {
    expect(asFileChanges([setting('/p/.claude/settings.json', 'off'), { type: 'none' }])).toEqual([setting('/p/.claude/settings.json', 'off')]);
    expect(asFileChanges([{ ...setting('/p', 'off'), value: 'disabled' }])).toBeNull();
    expect(asFileChanges([{ type: 'skill-setting', path: '/p', value: 'off', before: null }])).toBeNull();
  });
});

describe('the project settings gate', () => {
  it('writes a settings.local.json only in a repo the last scan read', async () => {
    setScannedRepos([]);
    const result = await applyFileChanges([setting(projectFile, 'off')], yes, home);
    expect(result.error).toMatch(/was not in Harbor's last scan of this computer/);
    expect(existsSync(projectFile)).toBe(false);
  });

  it("refuses the skill names that are an object's own machinery", async () => {
    writeFileSync(userFile, '{}\n');
    for (const skill of ['__proto__', 'constructor', 'prototype']) {
      const result = await applyFileChanges([{ ...setting(userFile, 'off'), skill }], yes, home);
      expect(result.error).toMatch(/is not a skill name Harbor will write/);
    }
    expect(readFileSync(userFile, 'utf8')).toBe('{}\n');
  });
});
