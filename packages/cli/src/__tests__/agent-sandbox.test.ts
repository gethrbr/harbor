// The rules `harbor doctor` uses to say whether an agent's
// own sandbox refuses writes to the harbor directory. See `agent-sandbox.ts`
// for where each rule was established (Codex by execution, Claude Code from
// its sandboxing docs).

import { describe, expect, it } from 'vitest';

import {
  claudeSandboxVerdict,
  codexSandboxVerdict,
  pathCovers,
} from '../agent-sandbox.js';

const HOME = '/Users/dana';
const HARBOR = '/Users/dana/.harbor';

const GUARDED_CLAUDE = JSON.stringify({
  sandbox: {
    enabled: true,
    allowUnsandboxedCommands: false,
    filesystem: { denyWrite: ['~/.harbor'] },
  },
  permissions: { deny: ['Edit(~/.harbor/**)'] },
});

describe('pathCovers', () => {
  it.each([
    ['/Users/dana/.harbor', true],
    ['/Users/dana/.harbor/', true],
    ['/Users/dana/.harbor/**', true],
    ['/Users/dana', true],
    ['/Users/dana/**', true],
    ['/', true],
    ['/Users/dana/.harbor/bin', false],
    ['/Users/dana/.harbor-dev', false],
    ['/Users/dana/project', false],
  ])('%s covers the harbor directory: %s', (base, expected) => {
    expect(pathCovers(base, HARBOR)).toBe(expected);
  });
});

describe('Claude Code', () => {
  it('is guarded with the sandbox on, no retry, a denyWrite and an Edit deny', () => {
    expect(claudeSandboxVerdict([GUARDED_CLAUDE], HOME, HARBOR)).toEqual({
      guarded: true,
      gaps: [],
    });
  });

  it('names every gap on a machine with no settings', () => {
    expect(claudeSandboxVerdict([''], HOME, HARBOR).gaps).toEqual([
      'sandbox off',
      'unsandboxed retry allowed',
      'no denyWrite for it',
      'no Edit deny rule for its file tools',
    ]);
  });

  // The sandbox wraps shell commands only; the Write tool answers to rules.
  it('is not guarded by the sandbox alone, because the file tools run outside it', () => {
    const sandboxOnly = JSON.stringify({
      sandbox: {
        enabled: true,
        allowUnsandboxedCommands: false,
        filesystem: { denyWrite: ['~/.harbor'] },
      },
    });
    expect(claudeSandboxVerdict([sandboxOnly], HOME, HARBOR).gaps).toEqual([
      'no Edit deny rule for its file tools',
    ]);
  });

  it('lets a higher layer switch the sandbox off, and managed settings win', () => {
    const projectOff = JSON.stringify({ sandbox: { enabled: false } });
    expect(claudeSandboxVerdict([GUARDED_CLAUDE, projectOff], HOME, HARBOR).gaps).toEqual([
      'sandbox off',
    ]);
    const managedOn = JSON.stringify({ sandbox: { enabled: true } });
    expect(
      claudeSandboxVerdict([GUARDED_CLAUDE, projectOff, managedOn], HOME, HARBOR).guarded
    ).toBe(true);
  });

  it('merges deny lists across layers', () => {
    const user = JSON.stringify({
      sandbox: { enabled: true, allowUnsandboxedCommands: false },
      permissions: { deny: ['Edit(~/.harbor/**)'] },
    });
    const project = JSON.stringify({ sandbox: { filesystem: { denyWrite: ['~/'] } } });
    expect(claudeSandboxVerdict([user, project], HOME, HARBOR).guarded).toBe(true);
  });

  it('reads `//` as absolute in a rule, and a bare `/` as the project, which is no cover', () => {
    const base = {
      sandbox: {
        enabled: true,
        allowUnsandboxedCommands: false,
        filesystem: { denyWrite: ['/Users/dana/.harbor'] },
      },
    };
    const absolute = JSON.stringify({
      ...base,
      permissions: { deny: ['Edit(//Users/dana/.harbor/**)'] },
    });
    const projectRelative = JSON.stringify({
      ...base,
      permissions: { deny: ['Edit(/Users/dana/.harbor/**)'] },
    });
    expect(claudeSandboxVerdict([absolute], HOME, HARBOR).guarded).toBe(true);
    expect(claudeSandboxVerdict([projectRelative], HOME, HARBOR).guarded).toBe(false);
  });

  it('skips a settings file that does not parse', () => {
    expect(claudeSandboxVerdict(['{ not json', GUARDED_CLAUDE], HOME, HARBOR).guarded).toBe(true);
  });
});

describe('Codex', () => {
  it.each(['workspace-write', 'read-only'])('is guarded under %s', (mode) => {
    expect(codexSandboxVerdict([`sandbox_mode = "${mode}"\n`], HOME, HARBOR)).toEqual({
      guarded: true,
      gaps: [],
    });
  });

  it('is open under danger-full-access', () => {
    expect(
      codexSandboxVerdict(['sandbox_mode = "danger-full-access"\n'], HOME, HARBOR).gaps
    ).toEqual(['sandbox_mode is danger-full-access']);
  });

  it('says so when the mode is not set', () => {
    expect(codexSandboxVerdict(['model = "gpt-5"\n'], HOME, HARBOR).gaps).toEqual([
      'sandbox_mode not set',
    ]);
  });

  it('is open when a writable root covers the harbor directory, on one line or several', () => {
    const table = [
      'sandbox_mode = "workspace-write"',
      '',
      '[sandbox_workspace_write]',
      'writable_roots = [',
      '  "/tmp/build",',
      '  "/Users/dana",',
      ']',
    ].join('\n');
    expect(codexSandboxVerdict([table], HOME, HARBOR).gaps).toEqual([
      'writable_roots has /Users/dana',
    ]);
    const dotted =
      'sandbox_mode = "workspace-write"\nsandbox_workspace_write.writable_roots = ["~/.harbor"]\n';
    expect(codexSandboxVerdict([dotted], HOME, HARBOR).gaps).toEqual([
      'writable_roots has ~/.harbor',
    ]);
  });

  it('reads sandbox_mode at the root only, not inside a table', () => {
    const profile = '[profiles.loose]\nsandbox_mode = "danger-full-access"\n';
    expect(
      codexSandboxVerdict([`sandbox_mode = "workspace-write"\n${profile}`], HOME, HARBOR).guarded
    ).toBe(true);
  });

  it("lets the project's config.toml override the user's mode", () => {
    expect(
      codexSandboxVerdict(
        ['sandbox_mode = "workspace-write"\n', "sandbox_mode = 'danger-full-access'\n"],
        HOME,
        HARBOR
      ).guarded
    ).toBe(false);
  });

  it('ignores a writable root that does not reach the harbor directory', () => {
    const text =
      'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nwritable_roots = ["/tmp/build"]\n';
    expect(codexSandboxVerdict([text], HOME, HARBOR).guarded).toBe(true);
  });
});
