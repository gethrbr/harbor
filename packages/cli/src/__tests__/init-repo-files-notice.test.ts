import { describe, expect, it } from 'vitest';

import { renderInit } from '../commands/init.js';
import type { InitResult } from '../commands/init.js';

const base: InitResult = {
  workspaceName: 'Acme',
  settingsPath: '/home/dana/.claude/settings.json',
  hooksDir: '/home/dana/.harbor/hooks',
  removedHooks: [],
  origins: ['git@github.com:acme/app.git'],
  boundRepo: '/home/dana/app',
  boundSpace: null,
  notInSpace: null,
  spaceChoices: [],
  rulesImport: null,
  elapsedMs: 0,
  installs: [
    {
      agent: 'claude',
      provider: 'claude-code',
      connectionId: 'conn_1',
      configPath: '/home/dana/.claude/settings.json',
      verifiedHooks: null,
      trustSkipped: null,
    },
  ],
  retired: { job: 'none', manual: [], removed: [], kept: [], pointerLinesRemoved: [] },
  guardrails: { kind: 'unsupported' },
  fellBackToClaude: false,
  harborCommand: { kind: 'present' },
  repoOff: null,
  outsideRepos: null,
  outsideReposSpace: null,
  machineReported: true,
};

describe('what init says about the repo it bound', () => {
  it('claims no files in it, because a bind writes none', () => {
    const out = renderInit(base);

    expect(out).not.toContain('Harbor wrote files into this repo');
    expect(out).not.toContain('harbor unbind');
  });

  it('still names the repo it bound, the positive control', () => {
    expect(renderInit(base)).toContain('/home/dana/app');
  });
});

describe('what init says about the retired sync', () => {
  it('says nothing on a machine the sync never touched', () => {
    expect(renderInit(base)).not.toContain('old sync');
    expect(renderInit(base)).not.toContain('Removed');
  });

  it('says what it took back, and names a file a person edited', () => {
    const out = renderInit({
      ...base,
      retired: {
        job: 'removed',
        manual: [],
        removed: ['/home/dana/.claude/skills/a/SKILL.md'],
        kept: [{ path: '/home/dana/.claude/docs/runbook.md', why: 'edited' }],
        pointerLinesRemoved: ['/home/dana/.claude/CLAUDE.md'],
      },
    });

    expect(out).toContain('Removed the background sync job and 2 files it wrote');
    expect(out).toContain('/home/dana/.claude/docs/runbook.md');
  });
});
