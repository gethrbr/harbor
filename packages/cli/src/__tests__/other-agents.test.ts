import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { detectOtherAgents, otherAgentChecks } from '../providers/other-agents.js';

let home: string;
let bin: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-other-agents-home-'));
  bin = join(home, 'bin');
  mkdirSync(bin);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Puts an executable called `name` on the test PATH. */
const install = (name: string): void => {
  const file = join(bin, name);
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
};

const devinConfig = (body: unknown): void => {
  mkdirSync(join(home, '.config', 'devin'), { recursive: true });
  writeFileSync(join(home, '.config', 'devin', 'config.json'), JSON.stringify(body));
};

describe('what doctor finds', () => {
  it('finds nothing on a machine with none of them', async () => {
    const seen = await detectOtherAgents(home, bin);
    expect(seen).toEqual({ devin: false, devinReadsClaude: true, uncovered: [] });
    expect(otherAgentChecks(seen, true)).toEqual([]);
  });

  it('names every uncovered agent on PATH, and no fix it cannot offer', async () => {
    install('gemini');
    install('opencode');
    const checks = otherAgentChecks(await detectOtherAgents(home, bin), true);
    expect(checks.map((c) => [c.label, c.state])).toEqual([
      ['Gemini CLI', 'warn'],
      ['OpenCode', 'warn'],
    ]);
    expect(checks[0]!.detail).toContain('no guardrails');
    expect(checks[0]!.fix).toBeUndefined();
  });

  it('does not call Copilot CLI uncovered', async () => {
    install('copilot');
    expect((await detectOtherAgents(home, bin)).uncovered).toEqual([]);
  });

  it('says Devin runs Harbor when the Claude hooks are installed and its import is on', async () => {
    install('devin');
    const checks = otherAgentChecks(await detectOtherAgents(home, bin), true);
    expect(checks).toEqual([
      expect.objectContaining({ label: 'Devin', state: 'ok' }),
    ]);
  });

  it('finds Devin from its config folder alone', async () => {
    devinConfig({});
    expect((await detectOtherAgents(home, bin)).devin).toBe(true);
  });

  it('warns when Devin is set not to read Claude Code config', async () => {
    devinConfig({ read_config_from: { claude: false } });
    const [check] = otherAgentChecks(await detectOtherAgents(home, bin), true);
    expect(check).toEqual(
      expect.objectContaining({ label: 'Devin', state: 'warn' })
    );
    expect(check!.fix).toContain('read_config_from.claude');
  });

  it('warns when Devin would read Claude hooks that are not installed', async () => {
    install('devin');
    const [check] = otherAgentChecks(await detectOtherAgents(home, bin), false);
    expect(check).toEqual(
      expect.objectContaining({ label: 'Devin', state: 'warn', fix: 'harbor init' })
    );
  });

  it('reads a malformed Devin config as Devin does no config: the import is on', async () => {
    mkdirSync(join(home, '.config', 'devin'), { recursive: true });
    writeFileSync(join(home, '.config', 'devin', 'config.json'), '{not json');
    expect((await detectOtherAgents(home, bin)).devinReadsClaude).toBe(true);
  });
});
