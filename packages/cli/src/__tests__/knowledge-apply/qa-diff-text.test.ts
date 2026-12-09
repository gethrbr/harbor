// QA finding 20: the confirm sheet must show the real path. A file name with a line
// break or a bidi override could make one file read as another.
import { describe, expect, it } from 'vitest';

import type { PlannedWrite } from '../../knowledge/apply/apply.js';
import { describeWrites } from '../../knowledge/apply/diff-text.js';

const write = (path: string): PlannedWrite => ({
  change: { type: 'file-edit', path, before: 'a\n', after: 'b\n' },
  path,
  current: 'a\n',
  mode: 0o644,
  inGit: true,
});

describe('the confirm sheet text', () => {
  it('a path with a line break cannot add a fake line to the file list', () => {
    const sneaky = '/Users/dev/code/app/notes\n  ~/code/app/CLAUDE.md';
    const { detail } = describeWrites([write(sneaky)], '/Users/dev');
    const list = detail.split('\n\n')[0]!;
    expect(list.split('\n')).toHaveLength(2);
  });

  it('a path with a right-to-left override is shown with the override made visible', () => {
    const sneaky = '/Users/dev/code/app/‮dm.EDUALC';
    const { detail } = describeWrites([write(sneaky)], '/Users/dev');
    expect(detail).not.toMatch(/[‪-‮⁦-⁩]/);
  });
});

describe('characters that could spoof the sheet', () => {
  it('writes out line breaks and bidi marks in a diff line, and keeps tabs', () => {
    const plan: PlannedWrite = {
      change: { type: 'file-edit', path: '/Users/dev/repo/CLAUDE.md', before: 'a\n', after: 'a\n- Use‮abc\r\n\tdeep\n' },
      path: '/Users/dev/repo/CLAUDE.md',
      current: 'a\n',
      mode: 0o644,
      inGit: true,
    };
    const { detail } = describeWrites([plan], '/Users/dev');
    expect(detail).toContain('+- Use<U+202E>abc\\r');
    expect(detail).toContain('+\tdeep');
    expect(detail).not.toMatch(/[‪-‮⁦-⁩\r]/);
  });

  it('refuses to apply a change whose path holds a control or bidi character', async () => {
    const { applyFileChanges } = await import('../../knowledge/apply/apply.js');
    for (const path of ['/Users/dev/repo/CLAUDE.md\n', '/Users/dev/repo/‮dm.EDUALC']) {
      const result = await applyFileChanges([{ type: 'file-edit', path, before: '', after: 'x' }], async () => true, '/Users/dev');
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/full, plain path/);
      expect(result.error).not.toMatch(/[\n‮]/);
    }
  });
});
