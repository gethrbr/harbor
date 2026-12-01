import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  captureHints,
  liveChangeAfter,
  liveChanges,
  liveCommandKey,
  parseTranscriptLine,
  recordLandedAfterWork,
  sessionChangedLiveSystems,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
  // point is to exercise the FILE the hook actually executes.
} from '../../hooks/_shared.mjs';

const keyOf = liveCommandKey as (command: unknown) => string | null;
const changesIn = liveChanges as (entry: unknown) => string[];
const changedLive = sessionChangedLiveSystems as (path: string, sinceMs?: number) => boolean;
const changeAfter = liveChangeAfter as (
  path: string,
  fromByte: unknown,
  sinceMs: number
) => { at: number | null; scannedTo: number };
const landedAfterWork = recordLandedAfterWork as (
  path: string,
  root: string,
  cwd: string,
  sinceMs?: number,
  options?: { prompts?: boolean }
) => boolean;
const hintsOf = captureHints as (path: string, root: string, cwd: string, sinceMs?: number) => string[];
const parseLine = parseTranscriptLine as (line: string) => unknown;

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';
const TOOL = 'mcp__harbor__harbor_record_learning';
const NOW = Date.parse('2026-11-01T18:50:00.000Z');
const at = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

const typed = (text: string, stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  promptSource: 'typed',
  origin: { kind: 'human' },
  message: { role: 'user', content: text },
});
/** The person's own `!` line, as Claude Code writes it. */
const bang = (command: string, stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  message: { role: 'user', content: `<bash-input>${command}</bash-input>` },
});
const assistant = (blocks: object[], stamp = at(0)): object => ({
  type: 'assistant',
  timestamp: stamp,
  message: { role: 'assistant', content: blocks },
});
const bash = (command: string, stamp = at(0)): object =>
  assistant([{ type: 'tool_use', id: `b-${command.length}`, name: 'Bash', input: { command } }], stamp);
const mcp = (name: string, input: object = {}, stamp = at(0)): object =>
  assistant([{ type: 'tool_use', id: `m-${name.length}`, name, input }], stamp);
const recordCall = (id: string, stamp = at(0)): object =>
  assistant([{ type: 'tool_use', id, name: TOOL, input: { content: 'x' } }], stamp);
const recordResult = (id: string, stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Recorded lrn_1' }] },
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'capture-live-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function transcriptOf(records: readonly object[]): string {
  const path = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return path;
}

describe('liveCommandKey: a change to how a live system is set up', () => {
  it.each([
    ['aws route53 change-resource-record-sets --hosted-zone-id Z1 --change-batch file://b.json', 'aws route53 change-resource-record-sets'],
    ['aws ssm put-parameter --overwrite --type SecureString --name /acme/x --value "s3cr3t"', 'aws ssm put-parameter'],
    ['aws --region us-east-1 iam update-account-password-policy --minimum-password-length 14', 'aws us-east-1 iam update-account-password-policy'],
    ['gh secret set ANALYTICS_HOST --repo acme/site --body "https://t.example.com"', 'gh secret set'],
    ['gh variable set REGION --body eu', 'gh variable set'],
    ['gh api -X POST repos/acme/site/rulesets --input rules.json', 'gh api POST'],
    ['gh api repos/acme/site/environments/production/deployment-branch-policies -f name=main', 'gh api POST'],
    ['gh api graphql -f query="mutation { addStar(input: {}) { clientMutationId } }"', 'gh api graphql mutation'],
    ['gh repo edit acme/site --delete-branch-on-merge', 'gh repo edit'],
    ['gh workflow disable nightly.yml', 'gh workflow disable'],
    ['gcloud secrets versions add api-key --data-file=-', 'gcloud secrets versions add'],
    ['az webapp config appsettings set --name app --settings A=1', 'az webapp config appsettings set'],
    ['kubectl apply -f deploy.yaml', 'kubectl apply'],
    ['kubectl -n prod scale deployment/web --replicas=3', 'kubectl prod scale'],
    ['helm upgrade --install web ./chart', 'helm upgrade'],
    ['terraform apply -auto-approve', 'terraform apply'],
    ['terraform -chdir=infra state rm aws_s3_bucket.old', 'terraform state rm'],
    ['pulumi up --yes', 'pulumi up'],
    ['vercel env add ANALYTICS_HOST production', 'vercel env add'],
    ['wrangler secret put API_KEY', 'wrangler secret put'],
    ['fly secrets set API_KEY=abc123', 'fly secrets set'],
    ['heroku config:set API_KEY=abc123 -a web', 'heroku config:set'],
    ['netlify env:set API_KEY abc123', 'netlify env:set'],
    ['supabase secrets set API_KEY=abc123', 'supabase secrets set'],
    ['doppler secrets set API_KEY abc123', 'doppler secrets set'],
    ['vault kv put secret/web api_key=abc123', 'vault kv put'],
    ['aws s3 mb s3://acme-logs', 'aws s3 mb'],
  ])('%s', (command, key) => {
    expect(keyOf(command)).toBe(key);
  });

  it('reads past wrappers, chains, loops and paths', () => {
    expect(keyOf('cd infra && terraform apply')).toBe('terraform apply');
    expect(keyOf('(cd infra && terraform apply)')).toBe('terraform apply');
    expect(keyOf('AWS_PROFILE=prod aws ssm put-parameter --name x --value y')).toBe('aws ssm put-parameter');
    expect(keyOf('npx -y vercel env add KEY production')).toBe('vercel env add');
    expect(keyOf('pnpm dlx wrangler secret put KEY')).toBe('wrangler secret put');
    expect(keyOf('/opt/homebrew/bin/aws ssm put-parameter --name x')).toBe('aws ssm put-parameter');
    expect(keyOf('for r in a b; do gh secret set "K_$r" --body x; done')).toBe('gh secret set');
    expect(keyOf('cat <<EOF | kubectl apply -f -\nkind: Service\nEOF')).toBe('kubectl apply');
  });

  it('never carries the value that was set', () => {
    for (const command of [
      'fly secrets set API_KEY=hunter2',
      'gh secret set API_KEY --body hunter2',
      'aws ssm put-parameter --name /k --value hunter2',
      'heroku config:set API_KEY=hunter2',
    ]) {
      expect(keyOf(command)).not.toMatch(/hunter2|API_KEY/);
    }
  });

  it.each([
    // Reads, including a flag value that is a verb.
    'aws ssm get-parameter --name /acme/x',
    'aws route53 list-resource-record-sets --hosted-zone-id Z1',
    'aws route53 get-change --id C1',
    'aws ecs describe-services --cluster c',
    'aws logs tail /ecs/web --follow',
    'gh secret list --repo acme/site',
    'gh run list --workflow deploy',
    'gh api repos/acme/site',
    'gh api --method GET repos/acme/site/pulls -f state=open',
    'gh api graphql -f query="query { viewer { login } }"',
    'terraform plan',
    'kubectl get pods',
    'kubectl rollout status deployment/web',
    'pulumi preview',
    'vercel env pull',
    // Delivery: the code ships, its decisions are in the pull request.
    'gh pr create --title x --body y',
    'gh pr edit 12 --body y',
    'gh pr merge 12 --squash',
    'gh release create v1.2.3',
    'gh workflow run deploy.yml --ref main',
    'gh run rerun 123',
    'npm publish',
    'docker push acme/web:1',
    'vercel --prod',
    'fly deploy',
    'git push origin main',
    // A tool's own setup on this machine.
    'aws configure set region us-east-1',
    'gcloud config set project acme',
    'gh auth login',
    'kubectl config use-context prod',
    'vercel link',
    'supabase start',
    // Words, not commands.
    'echo "gh secret set KEY"',
    'grep -rn "aws ssm put-parameter" docs',
    "cat > notes.md <<'EOF'\ngh secret set KEY --body x\naws ssm put-parameter --name y\nEOF",
    'terraform apply --dry-run',
    'npm install',
    '',
  ])('stays silent: %s', (command) => {
    expect(keyOf(command)).toBeNull();
  });
});

describe('liveChanges: every host and every hand', () => {
  it("reads the person's `!` line in Claude Code's frame", () => {
    expect(changesIn(bang('gh secret set K --body v'))).toEqual(['gh secret set']);
  });

  it('does not read a typed message that only quotes a command', () => {
    expect(changesIn(typed('should I run gh secret set K?'))).toEqual([]);
  });

  it("reads Copilot's `!` line, translated into Claude Code's frame", () => {
    const record = {
      type: 'tool.user_requested',
      data: { toolCallId: 't1', toolName: 'local_shell', arguments: { command: 'aws ssm put-parameter --name x --value y' } },
      id: 'e1',
      timestamp: at(0),
    };
    expect(changesIn(parseLine(JSON.stringify(record)))).toEqual(['aws ssm put-parameter']);
  });

  it("reads Codex's `!` line in both shapes it writes", () => {
    const framed = {
      timestamp: at(0),
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<user_shell_command>\n<command>\nterraform apply\n</command>\n<result>\nExit code: 0\n</result>\n</user_shell_command>',
          },
        ],
      },
    };
    const item = {
      timestamp: at(0),
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'CommandExecution', source: 'user_shell', command: ['/bin/zsh', '-lc', 'kubectl apply -f x.yaml'], status: 'completed' },
      },
    };
    const agentItem = { ...item, payload: { ...item.payload, item: { ...item.payload.item, source: 'agent' } } };
    expect(changesIn(framed)).toEqual(['terraform apply']);
    expect(changesIn(item)).toEqual(['kubectl apply']);
    // A frame quoted inside other text (a served block, a paste) is not the person running it.
    const quoted = JSON.parse(JSON.stringify(framed));
    quoted.payload.content[0].text = `a learning says: ${quoted.payload.content[0].text}`;
    expect(changesIn(quoted)).toEqual([]);
    expect(changesIn(typed('a learning says: <bash-input>gh secret set K</bash-input>'))).toEqual([]);
    // The agent's own command reaches the arm through its `exec` call, not this item.
    expect(changesIn(agentItem)).toEqual([]);
  });

  it("reads the agent's shell on Claude Code and Cursor", () => {
    expect(changesIn(bash('gh secret set K --body v'))).toEqual(['gh secret set']);
    const cursor = { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Shell', input: { command: 'terraform apply' } }] } };
    expect(changesIn(cursor)).toEqual(['terraform apply']);
  });

  it("reads Codex's code-mode `exec` call", () => {
    const exec = {
      timestamp: at(0),
      type: 'response_item',
      payload: { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd: "aws ssm put-parameter --name x"})' },
    };
    expect(changesIn(exec)).toEqual(['aws ssm put-parameter']);
  });

  it('reads an MCP call to a live provider that changes setup', () => {
    expect(changesIn(mcp('mcp__cloudflare__create_dns_record'))).toEqual(['cloudflare create_dns_record']);
    expect(changesIn(mcp('mcp__vercel__updateProjectSettings'))).toEqual(['vercel updateProjectSettings']);
    expect(changesIn(mcp('mcp__posthog__exec', { command: 'call project-settings-update {"a":1}' }))).toEqual([
      'posthog project-settings-update',
    ]);
  });

  it('leaves content servers, reads and git-host content alone', () => {
    expect(changesIn(mcp('mcp__notion__notion-create-pages'))).toEqual([]);
    expect(changesIn(mcp('mcp__claude_ai_Gmail__send_message'))).toEqual([]);
    expect(changesIn(mcp('mcp__github__list_label_ids'))).toEqual([]);
    expect(changesIn(mcp('mcp__github__create_pull_request'))).toEqual([]);
    expect(changesIn(mcp('mcp__github__create_or_update_file'))).toEqual([]);
    expect(changesIn(mcp('mcp__posthog__exec', { command: 'call change-feed-list' }))).toEqual([]);
    expect(changesIn(mcp('mcp__posthog__exec', { command: 'call execute-sql {"query":"update"}' }))).toEqual([]);
  });

  it("reads Cursor's and Codex's MCP calls", () => {
    const cursor = {
      role: 'assistant',
      message: {
        content: [{ type: 'tool_use', name: 'CallDynamicTool', input: { namespace: 'cloudflare', toolName: 'create_dns_record', arguments: {} } }],
      },
    };
    const codex = {
      timestamp: at(0),
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'aws', tool: 'put_parameter', arguments: {}, status: 'completed' } },
    };
    expect(changesIn(cursor)).toEqual(['cloudflare create_dns_record']);
    expect(changesIn(codex)).toEqual(['aws put_parameter']);
  });
});

describe('sessionChangedLiveSystems and recordLandedAfterWork', () => {
  const ROOT = '/repo';

  it('says yes on one live change, and no on reads alone', () => {
    expect(changedLive(transcriptOf([typed('set it up'), bang('aws route53 change-resource-record-sets --hosted-zone-id Z')]))).toBe(true);
    expect(changedLive(transcriptOf([typed('check it'), bash('aws route53 get-change --id C'), bash('gh pr create -t x')]))).toBe(false);
  });

  it('counts only what came after the window start', () => {
    const path = transcriptOf([bang('gh secret set K --body v', at(-60_000)), typed('ok', at(60_000))]);
    expect(changedLive(path, NOW)).toBe(false);
    expect(changedLive(path)).toBe(true);
  });

  it('takes a live change for work: a record from before it does not cover it', () => {
    const before = [typed('a'), recordCall('r1'), recordResult('r1'), bang('gh secret set K --body v')];
    expect(landedAfterWork(transcriptOf(before), ROOT, ROOT)).toBe(false);
    const after = [typed('a'), bang('gh secret set K --body v'), recordCall('r1'), recordResult('r1')];
    expect(landedAfterWork(transcriptOf(after), ROOT, ROOT)).toBe(true);
  });
});

describe('liveChangeAfter: the tail a settled latch reads', () => {
  it('finds a change after the pass, and reads only new bytes the next time', () => {
    const path = transcriptOf([typed('a', at(-10_000)), bash('ls', at(-5_000))]);
    const first = changeAfter(path, 0, NOW);
    expect(first.at).toBeNull();
    expect(first.scannedTo).toBe(readFileSync(path).length);
    writeFileSync(path, `${readFileSync(path, 'utf8')}${JSON.stringify(bang('gh secret set K --body v', at(5_000)))}\n`);
    expect(changeAfter(path, first.scannedTo, NOW).at).toBe(NOW + 5_000);
  });

  it('skips a change the agent already recorded after', () => {
    const path = transcriptOf([bang('gh secret set K --body v', at(5_000)), recordCall('r1', at(6_000)), recordResult('r1', at(7_000))]);
    expect(changeAfter(path, 0, NOW).at).toBeNull();
  });

  it('ignores a change from before the pass', () => {
    expect(changeAfter(transcriptOf([bang('gh secret set K --body v', at(-5_000))]), 0, NOW).at).toBeNull();
  });

  it('leaves a half-written last line for the next read', () => {
    const path = join(dir, 'partial.jsonl');
    const whole = `${JSON.stringify(typed('a', at(1_000)))}\n`;
    writeFileSync(path, `${whole}{"type":"user","timestamp":"${at(2_000)}","message":{"role":"user","content":"<bash-input>gh secr`);
    const read = changeAfter(path, 0, NOW);
    expect(read.at).toBeNull();
    expect(read.scannedTo).toBe(Buffer.byteLength(whole));
  });

  it('reads from the top when the offset is past the end', () => {
    const path = transcriptOf([bang('gh secret set K --body v', at(5_000))]);
    expect(changeAfter(path, 10_000_000, NOW).at).toBe(NOW + 5_000);
  });
});

describe('the hint names the change, never its value', () => {
  it('lists the latest kinds of change first', () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const path = transcriptOf([
      bang('aws route53 change-resource-record-sets --hosted-zone-id Z'),
      bang('gh secret set HOST --repo acme/site --body "https://t.example.com"'),
      bang('aws ssm put-parameter --name /acme/host --value "https://t.example.com"'),
    ]);
    const hints = hintsOf(path, repo, repo);
    expect(hints).toEqual([
      'changed outside the repo: `aws ssm put-parameter`, `gh secret set`, `aws route53 change-resource-record-sets`',
    ]);
    expect(hints.join(' ')).not.toContain('example.com');
  });
});

describe('the Stop hook, end to end', () => {
  let home: string;
  let repo: string;
  let harborDir: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-live-home-'));
    repo = await mkdtemp(join(tmpdir(), 'harbor-live-repo-'));
    harborDir = join(home, '.harbor');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } } })
    );
    mkdirSync(harborDir, { recursive: true });
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] }));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  // The transcript lives OUTSIDE the repo, or the file itself reads as repo work.
  function runStop(sessionId: string, records: readonly object[]): string {
    const path = join(home, `${sessionId}.jsonl`);
    writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    const result = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({ session_id: sessionId, cwd: repo, transcript_path: path }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    });
    expect(result.status).toBe(0);
    return result.stdout ?? '';
  }

  const latchPath = (sessionId: string): string => join(harborDir, 'capture', `${sessionId}.json`);
  const latch = (sessionId: string): Record<string, unknown> => JSON.parse(readFileSync(latchPath(sessionId), 'utf8'));

  // `c699cb3d` at its third Stop: two typed messages and the person's DNS change.
  const proxySetup = (): object[] => [
    typed('how do i set it up', at(-120_000)),
    bash('dig +short t.example.com', at(-110_000)),
    typed('ok it is on my clipboard', at(-60_000)),
    bang('aws route53 change-resource-record-sets --hosted-zone-id Z --change-batch file://b.json', at(-50_000)),
  ];

  it('fires on the first Stop after a live change, with two typed messages and no repo work', () => {
    const stdout = runStop('live-dns', proxySetup());
    const out = JSON.parse(stdout);
    expect(out).toMatchObject({ decision: 'block' });
    expect(out.reason).toMatch(/^Harbor capture pass: call harbor_record_learning/);
    expect(out.reason).toContain('changed outside the repo: `aws route53 change-resource-record-sets`');
    expect(existsSync(latchPath('live-dns'))).toBe(true);
  });

  it('stays silent on the same leg with only reads', () => {
    const records = [typed('how do i set it up'), bash('aws route53 list-hosted-zones'), typed('ok'), bash('gh pr create -t x -b y')];
    expect(runStop('live-reads', records).trim()).toBe('');
    expect(existsSync(latchPath('live-reads'))).toBe(false);
  });

  it('stays silent when the agent recorded after the change', () => {
    const records = [...proxySetup(), recordCall('r1', at(-40_000)), recordResult('r1', at(-39_000))];
    expect(runStop('live-recorded', records).trim()).toBe('');
  });

  describe('after the pass', () => {
    const settled = (sessionId: string, firedAt: string): void => {
      mkdirSync(join(harborDir, 'capture'), { recursive: true });
      writeFileSync(
        latchPath(sessionId),
        // createdAt on the real clock: the hook prunes a latch past its 3-day TTL by the
        // machine's time, so a fixed timestamp here would age out.
        JSON.stringify({ sessionId, createdAt: new Date().toISOString(), firedAt, retries: 0, settled: true })
      );
    };
    // A code session whose pass already went out and landed.
    const codeLeg = (): object[] => [
      typed('fix the header', at(-600_000)),
      { type: 'user', timestamp: at(-500_000), message: { role: 'user', content: 'Stop hook feedback:\nHarbor capture pass: call harbor_record_learning for anything' } },
      recordCall('p1', at(-499_000)),
      recordResult('p1', at(-498_000)),
    ];

    it('re-opens for a live change made after it, and asks about that change', () => {
      settled('live-after', at(-500_000));
      const records = [...codeLeg(), typed('now protect the deploy', at(-100_000)), bash('gh api -X PUT repos/acme/site/environments/production', at(-90_000))];
      const out = JSON.parse(runStop('live-after', records));
      expect(out).toMatchObject({ decision: 'block' });
      expect(out.reason).toContain('`gh api PUT`');
    });

    it('stays shut for delivery after it, and remembers how far it read', () => {
      settled('live-delivery', at(-500_000));
      const records = [...codeLeg(), typed('merge it', at(-100_000)), bash('gh pr merge 12 --squash', at(-90_000))];
      expect(runStop('live-delivery', records).trim()).toBe('');
      expect(latch('live-delivery')).toMatchObject({ settled: true });
      expect(latch('live-delivery').liveScannedTo).toBe(readFileSync(join(home, 'live-delivery.jsonl')).length);
    });

    it('stays shut when the agent recorded the change itself', () => {
      settled('live-own', at(-500_000));
      const records = [
        ...codeLeg(),
        bang('gh secret set K --body v', at(-100_000)),
        recordCall('r2', at(-90_000)),
        recordResult('r2', at(-89_000)),
      ];
      expect(runStop('live-own', records).trim()).toBe('');
      expect(latch('live-own')).toMatchObject({ settled: true });
    });
  });
});
