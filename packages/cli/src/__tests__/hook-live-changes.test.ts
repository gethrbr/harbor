// Live changes (`hooks/_live-changes.mjs`), imported in process from the source file: work that
// lands outside the repo and stays there. `capture-live-changes.test.ts` runs the full table
// against the shipped copy and the Stop hook; this checks each reader's branches here.

import { appendFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { liveChangeAfter, liveChanges, liveCommandKey, sessionChangedLiveSystems } from '../hooks/_live-changes.mjs';

const NOW = Date.parse('2026-11-01T18:50:00.000Z');
const at = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();
const TOOL = 'mcp__harbor__harbor_record_learning';

const assistant = (blocks: object[], stamp = at(0)): object => ({ type: 'assistant', timestamp: stamp, message: { role: 'assistant', content: blocks } });
const bash = (command: string, stamp = at(0)): object => assistant([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command } }], stamp);
const mcp = (name: string, input: unknown = {}): object => assistant([{ type: 'tool_use', id: 'm1', name, input }]);
const recordCall = (id: string, stamp = at(0)): object => assistant([{ type: 'tool_use', id, name: TOOL, input: {} }], stamp);
const recordResult = (id: string, stamp = at(0), content = 'Recorded lrn_1'): object => ({
  type: 'user',
  timestamp: stamp,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-live-unit-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const transcriptOf = (records: readonly object[]): string => {
  const path = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return path;
};

describe('liveCommandKey', () => {
  it.each([
    ['aws ssm put-parameter --name /p --value s3cret', 'aws ssm put-parameter'],
    ['heroku config:set KEY=VALUE', 'heroku config:set'],
    ['gcloud secrets versions add db --data-file=-', 'gcloud secrets versions add'],
    ['sudo env FOO=1 kubectl scale deploy/web --replicas=3', 'kubectl scale'],
    ['npx --yes vercel env rm X', 'vercel env rm'],
    ['pnpm dlx wrangler secret put KEY', 'wrangler secret put'],
    ['(cd infra && terraform apply)', 'terraform apply'],
    ['/usr/local/bin/fly secrets set A=b', 'fly secrets set'],
    ['gh secret set TOKEN', 'gh secret set'],
    ['gh api -X DELETE repos/a/b/hooks/1', 'gh api DELETE'],
    ['gh api repos/a/b/labels -f name=x', 'gh api POST'],
    ["gh api graphql -f query='mutation { x }'", 'gh api graphql mutation'],
    ['cat <<EOF | kubectl apply -f -\nkind: Pod\nEOF', 'kubectl apply'],
    ['echo start; stripe products:archive prod_1', 'stripe products:archive'],
  ])('%s is %s', (command, key) => {
    expect(liveCommandKey(command)).toBe(key);
  });

  it.each([
    'aws s3 ls',
    'gh run list --workflow deploy',
    'gh pr create --title x',
    'gh api repos/a/b',
    'gh api -X GET repos/a/b -f per_page=1',
    "gh api graphql -f query='{ viewer { login } }'",
    'aws configure set region us-east-1',
    'terraform apply --dry-run',
    'kubectl describe-update-actions',
    'vercel deploy --prod',
    "cat > notes.md <<'EOF'\ngh secret set X\nEOF",
    'git push',
    'sudo',
    'FOO=1',
    '',
  ])('%s is not a live change', (command) => {
    expect(liveCommandKey(command)).toBeNull();
  });

  it('is null for a non-string', () => {
    expect(liveCommandKey(5)).toBeNull();
  });
});

describe('liveChanges', () => {
  it("reads the agent's shell and the person's `!` lines in both frames", () => {
    expect(liveChanges(bash('aws ssm put-parameter --name x'))).toEqual(['aws ssm put-parameter']);
    expect(liveChanges({ message: { role: 'user', content: '<bash-input>gh secret set X</bash-input>' } })).toEqual(['gh secret set']);
    expect(
      liveChanges({ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_shell_command><command>fly secrets set A=b</command>' }] } }),
    ).toEqual(['fly secrets set']);
  });

  it("reads Codex's user_shell item, as a string or an argv", () => {
    const item = (command: unknown): object => ({ payload: { type: 'item_completed', item: { type: 'CommandExecution', source: 'user_shell', command } } });
    expect(liveChanges(item('doctl compute droplet create x'))).toEqual(['doctl compute droplet create']);
    expect(liveChanges(item(['/bin/zsh', '-lc', 'helm upgrade web chart']))).toEqual(['helm upgrade']);
    expect(liveChanges(item([1]))).toEqual([]);
  });

  it('reads MCP calls to a live provider that change setup, in every spelling', () => {
    expect(liveChanges(mcp('mcp__cloudflare-dns__createDnsRecord'))).toEqual(['cloudflare-dns createDnsRecord']);
    expect(liveChanges(assistant([{ type: 'tool_use', name: 'CallDynamicTool', input: { namespace: 'vercel', toolName: 'update_env', arguments: {} } }]))).toEqual([
      'vercel update_env',
    ]);
    expect(liveChanges(mcp('mcp_supabase_apply_migration'))).toEqual(['supabase_apply_migration supabase_apply_migration']);
    expect(liveChanges({ payload: { type: 'mcp_tool_call_end', invocation: { server: 'sentry', tool: 'disable_alert' } } })).toEqual(['sentry disable_alert']);
    expect(liveChanges({ payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'neon', tool: 'delete_project', arguments: {} } } })).toEqual([
      'neon delete_project',
    ]);
  });

  it("reads an exec-style tool's operation from its command, as JSON text or an object", () => {
    expect(liveChanges(mcp('mcp__posthog__exec', { command: 'call insight-create {"name":"x"}' }))).toEqual(['posthog insight-create']);
    expect(liveChanges(mcp('mcp__posthog__exec', JSON.stringify({ command: 'call feature-flag-update' })))).toEqual(['posthog feature-flag-update']);
    expect(liveChanges(mcp('mcp__posthog__exec', '{not json'))).toEqual([]);
    expect(liveChanges(mcp('mcp__posthog__exec', { command: 'call insight-list' }))).toEqual([]);
    expect(liveChanges(mcp('mcp__posthog__exec', { other: 1 }))).toEqual([]);
  });

  it('leaves content servers, reads and git-host content alone', () => {
    expect(liveChanges(mcp('mcp__notion__create_page'))).toEqual([]);
    expect(liveChanges(mcp('mcp__github__create_pull_request'))).toEqual([]);
    expect(liveChanges(mcp('mcp__github__list_label_ids'))).toEqual([]);
    expect(liveChanges(assistant([{ type: 'tool_use', name: 'CallDynamicTool', input: {} }]))).toEqual([]);
    expect(liveChanges(null)).toEqual([]);
  });
});

describe('sessionChangedLiveSystems', () => {
  it('says yes on one live change inside the window, no on reads or older changes', () => {
    const path = transcriptOf([bash('aws s3 ls'), bash('aws ssm put-parameter --name x', at(-60_000))]);
    expect(sessionChangedLiveSystems(path)).toBe(true);
    expect(sessionChangedLiveSystems(path, NOW - 1)).toBe(false);
    expect(sessionChangedLiveSystems(join(dir, 'missing.jsonl'))).toBe(false);
  });
});

describe('liveChangeAfter', () => {
  it('finds a change after the pass and reads only new bytes next time', () => {
    const path = transcriptOf([bash('gh secret set A', at(-10)), bash('gh secret set B', at(10))]);
    const first = liveChangeAfter(path, 0, NOW);
    expect(first.at).toBe(NOW + 10);
    expect(liveChangeAfter(path, first.scannedTo, NOW)).toEqual({ at: null, scannedTo: first.scannedTo });
    appendFileSync(path, `${JSON.stringify(bash('helm install x', at(20)))}\n`);
    expect(liveChangeAfter(path, first.scannedTo, NOW).at).toBe(NOW + 20);
  });

  it('clears a change the agent recorded after, but not for a failed or unpaired record', () => {
    expect(liveChangeAfter(transcriptOf([bash('gh secret set A', at(1)), recordCall('r1', at(2)), recordResult('r1', at(3))]), 0, NOW).at).toBeNull();
    expect(
      liveChangeAfter(transcriptOf([bash('gh secret set A', at(1)), recordCall('r1', at(2)), recordResult('r1', at(3), 'Failed to record learning: 500')]), 0, NOW).at,
    ).toBe(NOW + 1);
    expect(liveChangeAfter(transcriptOf([bash('gh secret set A', at(1)), recordResult('r9', at(3))]), 0, NOW).at).toBe(NOW + 1);
  });

  it('leaves a half-written last line, and reads from the top past the end', () => {
    const path = join(dir, 'half.jsonl');
    writeFileSync(path, `${JSON.stringify(bash('gh secret set A', at(1)))}\n{"half`);
    const read = liveChangeAfter(path, 0, NOW);
    expect(read.at).toBe(NOW + 1);
    expect(liveChangeAfter(path, read.scannedTo, NOW).scannedTo).toBe(read.scannedTo);
    expect(liveChangeAfter(path, 10_000_000, NOW).at).toBe(NOW + 1);
    writeFileSync(path, 'no newline at all');
    expect(liveChangeAfter(path, 0, NOW)).toEqual({ at: null, scannedTo: 0 });
  });

  it('skips blank and unparseable lines', () => {
    const path = join(dir, 'mixed.jsonl');
    writeFileSync(path, `\n{oops\n${JSON.stringify(bash('gh secret set A', at(1)))}\n`);
    expect(liveChangeAfter(path, 0, NOW).at).toBe(NOW + 1);
  });

  it('answers nothing for a missing file, keeping a usable offset', () => {
    expect(liveChangeAfter(join(dir, 'gone.jsonl'), 42, NOW)).toEqual({ at: null, scannedTo: 42 });
    expect(liveChangeAfter(join(dir, 'gone.jsonl'), 'x', NOW)).toEqual({ at: null, scannedTo: 0 });
  });
});
