// Shell commands Harbor answers itself because they provably only read. Pure
// parsing: nothing here runs a command or touches a home folder.

import { describe, expect, it } from 'vitest';

import { ChatGrants, RunGate } from '../approvals.js';
import type { ApprovalAsk, ApprovalAuto } from '../bridge.js';
import { isReadOnlyCommand, readOnlyRefusal, sedScriptOnlyPrints } from '../read-only-command.js';

// Config folders built from their names, as the module does.
const dot = (name: string): string => `.${name}`;

describe('commands that only read', () => {
  it.each([
    // The asks from the person's chat.
    'cd /Users/x/harbor-release && sed -n 200,700p packages/desktop/src/thread-runs.ts',
    // Readers and their flags.
    'pwd',
    'ls -la src',
    'cat package.json',
    'head -n 40 README.md',
    'tail -n 20 log.txt',
    'tail -20 log.txt',
    'wc -l src/*.ts',
    "sed -n '1,50p;100,120p' a.ts",
    "sed -n -e '/start/,/end/p' a.ts",
    "sed -n 's/foo/bar/gp' a.ts",
    "sed -n '$p' a.ts",
    "sed -n '10,+5{p;}' a.ts",
    "sed -En '/^export /=' a.ts",
    "grep -rn 'TODO' src",
    'grep -c foo a.ts b.ts 2>&1',
    "rg -n 'ask\\(' packages/desktop/src",
    "find . -name '*.ts' -not -path './node_modules/*'",
    'find src -type f | sort | uniq -c',
    'git branch',
    'git branch -a',
    'git branch --show-current',
    'git branch --list "feat/*"',
    'git rev-parse --abbrev-ref HEAD',
    'git ls-files | wc -l',
    'git remote -v',
    'git config --get remote.origin.url',
    "jq '.scripts' package.json",
    'cut -d: -f1 a.txt | tr a-z A-Z | nl',
    'file a.png; stat a.png; du -sh src',
    'basename /a/b.ts && dirname /a/b.ts && realpath .',
    "echo done && printf '%s\\n' ok && true",
    'which node',
    'ls src || echo missing',
    'cat "a file.txt" \'b file.txt\'',
    'ls src/\nls',
  ])('reads: %s', (command) => {
    expect(readOnlyRefusal(command)).toBeNull();
  });
});

describe('commands that ask the person', () => {
  it.each([
    // Writes and runs.
    'sed -i s/a/b/ a.ts',
    "sed -n -i '' 's/a/b/p' a.ts",
    'sed -ni s/a/b/p a.ts',
    "sed -n '1w out.txt' a.ts",
    "sed -n 's/a/b/w out.txt' a.ts",
    "sed -n 's/a/b/e' a.ts",
    "sed -n '1e rm x' a.ts",
    "sed -n -f script.sed a.ts",
    "sed '1,5p' a.ts",
    'find . -delete',
    'find . -name x -exec rm {} \\;',
    "find . -execdir cat '{}' +",
    'find . -fprint out.txt',
    'git -c core.pager=sh push',
    'git -c x push',
    'git push',
    'git commit -m x',
    'git checkout main',
    'git branch -D old',
    'git branch new-branch',
    'git remote add evil https://x',
    'git config user.name x',
    // These run whatever the repo's config names (core.fsmonitor, diff.external,
    // a textconv driver), so they ask even with no flag (security review 2026-12-13).
    'git status',
    'git status --short',
    'git log --oneline -20',
    'git diff --stat HEAD~1',
    'git show HEAD:package.json',
    'git -C ../other log -5 --format=%h',
    'git blame -L 10,20 a.ts',
    'git diff --output=x.patch',
    'git diff --ext-diff',
    'git log --output x',
    'git stash',
    'tail -f log.txt',
    'tail -F log.txt',
    'tail -20f log.txt',
    'tail --follow=name log.txt',
    'sort -o out.txt a.txt',
    'sort --compress-program=sh a.txt',
    'uniq a.txt b.txt',
    'file -C -m magic',
    'printf -v PATH /tmp/evil && ls',
    'rg --pre ./x foo',
    'jq -n env',
    "jq -n '$ENV.TOKEN'",
    // Redirects, substitutions and shell syntax.
    'ls > out',
    'ls >> out',
    'cat < in',
    'cat a 1>/dev/null',
    'ls &> out',
    'echo $(rm x)',
    'echo `rm x`',
    'echo "$(rm x)"',
    'echo $HOME',
    'cat <(ls)',
    'cat a | sh',
    'cat a | xargs rm',
    'ls & rm x',
    'ls |& cat',
    '(cd x && ls)',
    '{ ls; }',
    'echo {a,b}',
    'FOO=1 ls',
    'cat <<EOF\nx\nEOF',
    "ls # '\nrm -rf x\n'",
    'ls &&',
    'ls ;; ls',
    "cat 'unclosed",
    '/bin/rm -rf x',
    './script.sh',
    'rm -rf dist',
    'npm test',
    'env',
    'xargs cat',
    '',
    // Sensitive paths.
    `cat ~/${dot('ssh')}/id_rsa`,
    'cat id_ed25519',
    `ls ~/${dot('aws')}`,
    `cat ~/${dot('aws')}/credentials`,
    'cat .env',
    'cat .env.local',
    'cat config/credentials.json',
    'cat server.pem',
    'cat tls/server.key',
    `cd ~/${dot('gnupg')} && ls`,
    `cat ~/${dot('netrc')}`,
    `cat ~/${dot('npmrc')}`,
    `cat ~/${dot('config')}/gh/hosts.yml`,
    `cat ~/${dot('claude')}/settings.json`,
    `ls ~/${dot('codex')}`,
    `cat ~/${dot('harbor')}/config.json`,
    `cat ~/${dot('claude')}.json`,
    'security dump-keychain',
    'cat ~/Library/Keychains/login.keychain-db',
    'git show HEAD:.env',
    `grep -r token ~/${dot('ssh')}`,
    // Globs that could reach a secret.
    'cat ~/.s*/id*',
    'cat ~/.*',
    'cat *',
    'cat i*',
    'cat ~/*/c*',
  ])('asks: %s', (command) => {
    expect(readOnlyRefusal(command)).not.toBeNull();
  });

  it('says why it asks', () => {
    expect(readOnlyRefusal('ls > out')).toBe('a redirect');
    expect(readOnlyRefusal('npm test')).toBe('npm is not a known reader');
    expect(readOnlyRefusal('cat .env')).toBe('a sensitive path: .env');
  });
});

describe('sed scripts', () => {
  it('lets through only selecting and printing', () => {
    expect(sedScriptOnlyPrints('1,10p')).toBe(true);
    expect(sedScriptOnlyPrints('/a/,/b/{/c/!p}')).toBe(true);
    expect(sedScriptOnlyPrints('\\,x,p')).toBe(true);
    expect(sedScriptOnlyPrints('s,a/b,c,gp')).toBe(true);
    expect(sedScriptOnlyPrints('y/abc/xyz/;p')).toBe(true);
    expect(sedScriptOnlyPrints('$=')).toBe(true);
    expect(sedScriptOnlyPrints('1~2p')).toBe(true);
    expect(sedScriptOnlyPrints('10q')).toBe(true);
    for (const script of ['w out', '1W out', 'e ls', 'r other', 'R other', '1a text', 'i\\', 'c x', ':a;b a', 's/a/b/w out', 's/a/b/e', '{p', 'p}', 's/a/b', '1,']) {
      expect(sedScriptOnlyPrints(script)).toBe(false);
    }
  });
});

describe("the gate's order", () => {
  const gateOn = (more: Partial<ConstructorParameters<typeof RunGate>[0]> = {}): { gate: RunGate; asked: ApprovalAsk[]; autos: Omit<ApprovalAuto, 'count'>[] } => {
    const asked: ApprovalAsk[] = [];
    const autos: Omit<ApprovalAuto, 'count'>[] = [];
    let n = 0;
    const gate = new RunGate({ cwd: '/w', newId: () => `id${++n}`, onAsk: (ask) => asked.push(ask), onSettled: () => undefined, onAuto: (auto) => autos.push(auto), ...more });
    return { gate, asked, autos };
  };

  it('answers a read-only Bash command itself, saying it only reads', async () => {
    const { gate, asked, autos } = gateOn();
    const command = 'cd /Users/x/harbor-release && sed -n 200,700p packages/desktop/src/thread-runs.ts';
    expect(await gate.ask({ toolName: 'Bash', input: { command } })).toEqual({ behavior: 'allow', updatedInput: { command } });
    expect(asked).toEqual([]);
    expect(autos).toEqual([expect.objectContaining({ tool: 'Bash', action: 'run', detail: command, why: 'read-only', grantId: null, rule: null, reason: null })]);
    gate.close();
  });

  it('still asks for a command that is not provably a read, and for a tool that is not Bash', () => {
    const { gate, asked, autos } = gateOn();
    void gate.ask({ toolName: 'Bash', input: { command: 'cat a | sh' } });
    void gate.ask({ toolName: 'Bash', input: {} });
    void gate.ask({ toolName: 'Read', input: { command: 'ls' } });
    expect(asked.map((ask) => ask.tool)).toEqual(['Bash', 'Bash', 'Read']);
    expect(autos).toEqual([]);
    gate.close();
  });

  it('asks when a Harbor rule holds the command, even one that only reads', () => {
    const { gate, asked, autos } = gateOn({ ruleFor: () => ({ id: 'no-peek', text: 'Ask before reading the other repo.' }) });
    void gate.ask({ toolName: 'Bash', input: { command: 'ls packages' } });
    expect(asked.map((ask) => ask.rule?.id)).toEqual(['no-peek']);
    expect(autos).toEqual([]);
    gate.close();
  });

  it('comes before the chat grants: a read is reported as read-only, not as the grant', async () => {
    const grants = new ChatGrants(() => 'g1');
    grants.add('Bash\u0000ls');
    const { gate, autos } = gateOn({ grants });
    await gate.ask({ toolName: 'Bash', input: { command: 'ls' } });
    expect(autos.map((auto) => [auto.why, auto.grantId])).toEqual([['read-only', null]]);
    gate.close();
  });

  it("Harbor's own tools still go through silently, before any of it", async () => {
    const { gate, autos } = gateOn();
    expect(await gate.ask({ toolName: 'mcp__harbor__harbor_get_knowledge', input: {} })).toMatchObject({ behavior: 'allow' });
    expect(autos).toEqual([]);
    gate.close();
  });
});

it('isReadOnlyCommand agrees with readOnlyRefusal', () => {
  expect(isReadOnlyCommand('ls')).toBe(true);
  expect(isReadOnlyCommand('ls > x')).toBe(false);
});
