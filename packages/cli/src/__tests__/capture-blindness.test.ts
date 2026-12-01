import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point is to exercise the FILE the agent actually executes.
import { recordLandedAfterWork, sessionDidRepoWork, sessionRanWritingCommand } from '../../hooks/_shared.mjs';

type Gate = (transcript: string, root: string, cwd: string, sinceMs?: number) => boolean;
const didWork = sessionDidRepoWork as Gate;
const landedAfterWork = recordLandedAfterWork as Gate;
const ranWrite = sessionRanWritingCommand as (transcript: string) => boolean;

let dir: string;
let repo: string;
let transcript: string;

/** The session window opens here; anything stamped earlier predates us. */
const SESSION_START = Date.now() - 60_000;
const BEFORE_SESSION = SESSION_START - 3_600_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'capture-blind-'));
  repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't'], { stdio: 'ignore' });
  writeFileSync(join(repo, 'seed.ts'), 'export const a = 1;\n');
  execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'seed'], { stdio: 'ignore' });
  transcript = join(dir, 'session.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const writeTranscript = (blocks: unknown[], stampMs: number = Date.now()): void => {
  writeFileSync(
    transcript,
    blocks
      .map((b) =>
        JSON.stringify({
          timestamp: new Date(stampMs).toISOString(),
          message: { role: 'assistant', content: [b] },
        })
      )
      .join('\n') + '\n'
  );
};

const writeCursorTranscript = (blocks: unknown[]): void => {
  writeFileSync(
    transcript,
    blocks.map((b) => JSON.stringify({ role: 'assistant', message: { role: 'assistant', content: [b] } })).join('\n') + '\n'
  );
};

const bash = (command: string) => ({ type: 'tool_use', name: 'Bash', input: { command } });
const edit = (file_path: string) => ({ type: 'tool_use', name: 'Edit', input: { file_path } });

/** Put a real file in the repo and stamp when it was last touched. */
const touchRepoFile = (rel: string, whenMs: number): void => {
  const full = join(repo, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, 'changed\n');
  const secs = whenMs / 1000;
  utimesSync(full, secs, secs);
};

describe('the direct arm: unchanged, and still precise', () => {
  it('fires on an Edit naming a path inside the repo', () => {
    writeTranscript([edit(join(repo, 'seed.ts'))]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });

  it('does NOT fire on an Edit outside the repo', () => {
    writeTranscript([edit(join(dir, 'elsewhere.ts'))]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });
});

describe('the indirect arm: the 43% that used to be invisible', () => {
  it('fires on a heredoc that really changed a repo file', () => {
    writeTranscript([bash(`cat > ${join(repo, 'new.ts')} <<'EOF'\nexport const b = 2;\nEOF`)]);
    touchRepoFile('new.ts', Date.now());
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });

  it('fires on `sed -i`', () => {
    writeTranscript([bash(`sed -i '' 's/a/b/' ${join(repo, 'seed.ts')}`)]);
    touchRepoFile('seed.ts', Date.now());
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });

  it('fires on a python heredoc: the shape that has no target path at all', () => {
    writeTranscript([bash("python3 - <<'PY'\nopen('x','w').write('hi')\nPY")]);
    touchRepoFile('x', Date.now());
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });
});

describe('the negative cases: why this is an AND', () => {
  it('does NOT fire on a read-only session, however many commands it ran', () => {
    writeTranscript([
      bash('ls -la'),
      bash('grep -rn foo .'),
      bash('git status --short'),
      bash('cat package.json'),
      bash('npm test 2>&1 | tail -5'),
    ]);
    touchRepoFile('seed.ts', Date.now()); // something else changed the tree
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT fire when the write went to /dev/null', () => {
    writeTranscript([bash('node build.js > /dev/null 2>&1')]);
    touchRepoFile('seed.ts', Date.now());
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT fire when we wrote, but nothing in the repo changed', () => {
    writeTranscript([bash('cat > /tmp/scratch.txt <<EOF\nhi\nEOF')]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT cross-attribute a peer session editing the same checkout', () => {
    writeTranscript([bash('rg --files')]); // we only read
    touchRepoFile('peer.ts', Date.now()); // another tool wrote
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT count a file that was already dirty before the session opened', () => {
    writeTranscript([bash(`cat > ${join(repo, 'old.ts')} <<'EOF'\nx\nEOF`)]);
    touchRepoFile('old.ts', BEFORE_SESSION);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT count a build writing into dist/', () => {
    writeTranscript([bash('npm run build > /tmp/log 2>&1')]);
    touchRepoFile('dist/index.js', Date.now());
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });
});

describe('sessionRanWritingCommand: the attribution half on its own', () => {
  const writes = [
    'cp a b',
    'mv a b',
    'mkdir -p x/y',
    'rm -rf x',
    'touch f',
    'chmod +x f',
    "sed -i '' s/a/b/ f",
    'tee out.txt',
    'npm install',
    'pnpm add left-pad',
    'git commit -m x',
    'git checkout -- .',
    'git stash',
    'echo hi > f',
    'echo hi >> f',
    "python3 - <<'PY'\npass\nPY",
  ];
  const reads = [
    'ls -la',
    'grep -rn foo .',
    'cat f',
    'git status --porcelain',
    'git log --oneline -5',
    'npm test',
    'npm run typecheck 2>&1 | tail -3',
    'node x.js > /dev/null',
    'node x.js 2>&1',
    'find . -name "*.ts"',
    'wc -l f',
  ];

  it.each(writes)('counts %j as a write', (command) => {
    writeTranscript([bash(command)]);
    expect(ranWrite(transcript)).toBe(true);
  });

  it.each(reads)('does NOT count %j as a write', (command) => {
    writeTranscript([bash(command)]);
    expect(ranWrite(transcript)).toBe(false);
  });
});

describe('command-position anchoring: the false positives measured on real data', () => {
  const readsThatLookLikeWrites = [
    "sed -n '100,140p' packages/cli/e2e/install.e2e.mjs",
    'grep -n "runCli\\|seedHome\\|installHooks" packages/cli/e2e/install.e2e.mjs',
    'cat packages/cli/src/install-hooks.ts',
    'ls packages/cli/src/__tests__/reclaim.test.ts',
    'wc -l docs/patch-notes/CHANGELOG.md',
  ];

  it.each(readsThatLookLikeWrites)('does NOT call %j a write', (command) => {
    writeTranscript([bash(command)]);
    expect(ranWrite(transcript)).toBe(false);
  });

  // …and the same verbs DO count where they are actually verbs.
  const realWrites = [
    'cd /tmp && cp a b',
    'for f in *.ts; do cp $f $f.bak; done',
    'mkdir -p x | tee log',
    'if [ -f a ]; then rm a; fi',
    'ls && mv a b',
  ];

  it.each(realWrites)('still counts %j as a write', (command) => {
    writeTranscript([bash(command)]);
    expect(ranWrite(transcript)).toBe(true);
  });
});

const writeRawTranscript = (records: unknown[], stampMs: number = Date.now()): void => {
  writeFileSync(
    transcript,
    records.map((r) => JSON.stringify({ timestamp: new Date(stampMs).toISOString(), ...(r as object) })).join('\n') + '\n'
  );
};

const shell = (command: string) => ({ type: 'tool_use', name: 'Shell', input: { command } });
const cursorWrite = (path: string) => ({ type: 'tool_use', name: 'Write', input: { path } });
const strReplace = (path: string) => ({ type: 'tool_use', name: 'StrReplace', input: { path } });
const applyPatch = (patch: string) => ({ type: 'tool_use', name: 'ApplyPatch', input: patch });
const codexExec = (input: string) => ({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input } });
const codexPatch = (paths: string[], success: boolean) => ({
  type: 'event_msg',
  payload: {
    type: 'patch_apply_end',
    success,
    changes: Object.fromEntries(paths.map((p) => [p, { type: 'update' }])),
  },
});
const codexFileChange = (paths: string[], status: string) => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: 'FileChange',
      id: 'exec-fixture',
      changes: Object.fromEntries(paths.map((p) => [p, { type: 'update', unified_diff: '@@ -1 +1,2 @@\n x\n+y\n', move_path: null }])),
      status,
    },
  },
});

describe('Cursor: Claude’s shape, a different vocabulary', () => {
  it('fires on `Write`, which keys the target under `path`, not `file_path`', () => {
    writeCursorTranscript([cursorWrite(join(repo, 'seed.ts'))]);
    expect(didWork(transcript, repo, repo)).toBe(true);
  });

  it('fires on `StrReplace`', () => {
    writeCursorTranscript([strReplace(join(repo, 'seed.ts'))]);
    expect(didWork(transcript, repo, repo)).toBe(true);
  });

  it('fires on `ApplyPatch`, whose input is the patch STRING, not an object', () => {
    writeCursorTranscript([
      applyPatch(`*** Begin Patch\n*** Add File: ${join(repo, 'added.ts')}\n+export const x = 1;\n*** End Patch`),
    ]);
    expect(didWork(transcript, repo, repo)).toBe(true);
  });

  it('does NOT fire on an ApplyPatch targeting a file outside the repo', () => {
    writeCursorTranscript([applyPatch(`*** Begin Patch\n*** Add File: ${join(dir, 'elsewhere.ts')}\n+x\n*** End Patch`)]);
    expect(didWork(transcript, repo, repo)).toBe(false);
  });

  it('counts `Shell` as the shell: Cursor’s spelling of Bash', () => {
    writeCursorTranscript([shell(`sed -i '' s/a/b/ ${join(repo, 'seed.ts')}`)]);
    expect(ranWrite(transcript)).toBe(true);
  });

  it('does NOT count a read-only `Shell`: the 3 sessions that only ran `ls`', () => {
    writeCursorTranscript([shell('ls'), shell('ls -la'), shell('git status --short --branch')]);
    expect(ranWrite(transcript)).toBe(false);
  });
});

describe('Codex: an outcome record, and a shell nested in a JS program', () => {
  it('fires on `patch_apply_end`, which names the files it actually changed', () => {
    writeRawTranscript([codexPatch([join(repo, 'seed.ts')], true)]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });

  it('does NOT fire on a patch that FAILED: it changed nothing', () => {
    writeRawTranscript([codexPatch([join(repo, 'seed.ts')], false)]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('fires on a code-mode `FileChange`, which is how `apply_patch` inside `exec` logs', () => {
    writeRawTranscript([codexFileChange([join(repo, 'math.js'), join(repo, 'README.md')], 'completed')]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });

  it('does NOT fire on a `FileChange` that did not complete', () => {
    writeRawTranscript([codexFileChange([join(repo, 'seed.ts')], 'failed')]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT fire on a `FileChange` outside the repo', () => {
    writeRawTranscript([codexFileChange([join(dir, 'elsewhere.ts')], 'completed')]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('lifts the shell out of `tools.exec_command({cmd})`', () => {
    writeRawTranscript([codexExec('const r = await tools.exec_command({"cmd":"printf hello > probe.txt","workdir":"/tmp/x"});')]);
    expect(ranWrite(transcript)).toBe(true);
  });

  it('does NOT count a read lifted out of the same wrapper', () => {
    writeRawTranscript([codexExec(`const r = await tools.exec_command({"cmd":"sed -n '1,240p' README.md","workdir":"/tmp/x"});`)]);
    expect(ranWrite(transcript)).toBe(false);
  });

  const jsThatIsNotShell = [
    { why: "arrow into a regex literal", input: "const matches = ALL_TOOLS.filter(x => /harbor_(memory_read|get_knowledge|record_learning)/i.test(x.name)); text(m" },
    { why: "arrow into an identifier", input: "const ms = ALL_TOOLS.filter(x => x.name.includes(\"harbor\")).map(x=>x.name+\": \"+x.description).join(\"\\n\"); co" },
    { why: "the words npm install, inside PROSE", input: "const r = await tools.mcp__harbor__harbor_memory_write({scope:\"codebase\",repoSlug:\"acme--web\",fileName:\"overview.md\",content:\"# Codex provider integration\\n\\n- The chat app supports Codex as an experimental second chat provider, sharing the renderer `ChatProvider` interface and existing chat timeline, safety, worktree, KG injection/recall, and session infrastructure with Claude Code.\\n- Codex chat uses a persistent `codex app-server` v2 process over stdio; `CodexAppServerAdapter` normalizes its thread/turn/item protocol into the existing `ChatEvent` union.\\n- The primary MCP setup is ephemeral: start `codex app-server` with `-c mcp_servers.harbor={url=…,bearer_token_env_var=\\\"HARBOR_MCP_TOKEN\\\"}` and pass the minted token only in the child environment; do not write to `~/.codex` for in-app chat.\\n- Authentication and onboarding shell out to `codex login` / `codex login status`; installation uses `npm i -g @openai/codex` with a partial-install guard.\\n- Provider selection is o" },
    { why: "a patch assembled in JS", input: "const patch = \"*** Begin Patch\\n*** Update File: /Users/dev/acme/packages/frontend/app/components/orders/orders/history/order-history-table.tsx\\n@@\\n const invalidateOrderQueries = () => {\\n@@\\n queryClient.invalidateQueries({ queryKey: [\\\"order-columns\\\", orde" },
  ];

  it.each(jsThatIsNotShell)('does NOT read the JS wrapper as a command: $why', ({ input }) => {
    writeRawTranscript([codexExec(input)]);
    expect(ranWrite(transcript)).toBe(false);
  });
});

describe('the re-arm window: what `sinceMs` does to the transcript scans', () => {
  const REARM = Date.now() - 30_000;
  const BEFORE_REARM = REARM - 3_600_000;

  /** One transcript, two eras: what a long session's file actually looks like. */
  const writeTwoEras = (before: unknown[], after: unknown[]): void => {
    const stamp = (blocks: unknown[], ms: number) =>
      blocks.map((b) =>
        JSON.stringify({
          timestamp: new Date(ms).toISOString(),
          message: { role: 'assistant', content: [b] },
        })
      );
    writeFileSync(transcript, [...stamp(before, BEFORE_REARM), ...stamp(after, Date.now())].join('\n') + '\n');
  };

  it('the direct arm still fires on hour-one work when there is NO window', () => {
    writeTranscript([edit(join(repo, 'seed.ts'))], BEFORE_REARM);
    expect(didWork(transcript, repo, repo)).toBe(true);
  });

  it('...and does NOT, once a window opens after it', () => {
    writeTranscript([edit(join(repo, 'seed.ts'))], BEFORE_REARM);
    expect(didWork(transcript, repo, repo, REARM)).toBe(false);
  });

  it('fires again the moment the session edits something new', () => {
    writeTwoEras([edit(join(repo, 'seed.ts'))], [edit(join(repo, 'new.ts'))]);
    expect(didWork(transcript, repo, repo, REARM)).toBe(true);
  });

  it('does NOT let a stale write command borrow a peer’s fresh edit', () => {
    writeTranscript([bash(`cat > ${join(repo, 'mine.ts')} <<'EOF'\nx\nEOF`)], BEFORE_REARM);
    touchRepoFile('peer.ts', Date.now());
    expect(didWork(transcript, repo, repo, REARM)).toBe(false);
  });

  it('...and does fire when the write itself lands inside the window', () => {
    writeTranscript([bash(`cat > ${join(repo, 'mine.ts')} <<'EOF'\nx\nEOF`)], Date.now());
    touchRepoFile('mine.ts', Date.now());
    expect(didWork(transcript, repo, repo, REARM)).toBe(true);
  });

  it('windows Codex’s outcome records the same way', () => {
    writeRawTranscript([codexPatch([join(repo, 'seed.ts')], true)], BEFORE_REARM);
    expect(didWork(transcript, repo, repo)).toBe(true);
    expect(didWork(transcript, repo, repo, REARM)).toBe(false);
  });

  it('treats a record it cannot date as OUTSIDE the window: Cursor, measured', () => {
    writeCursorTranscript([cursorWrite(join(repo, 'seed.ts'))]);
    expect(didWork(transcript, repo, repo)).toBe(true);
    expect(didWork(transcript, repo, repo, REARM)).toBe(false);
  });
});

describe('a linked worktree of the repo is the repo', () => {
  /** A linked worktree of `of`, at `at`, which is outside it. */
  const addWorktree = (of: string, at: string): string => {
    execFileSync('git', ['-C', of, 'worktree', 'add', '-q', '--detach', at], { stdio: 'ignore' });
    return at;
  };

  /** A second, unrelated repo with one commit. */
  const otherRepo = (): string => {
    const other = join(dir, 'other');
    mkdirSync(other, { recursive: true });
    execFileSync('git', ['-C', other, 'init', '-q'], { stdio: 'ignore' });
    writeFileSync(join(other, 'seed.ts'), 'export const b = 1;\n');
    execFileSync('git', ['-C', other, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', other, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'seed'], {
      stdio: 'ignore',
    });
    return other;
  };

  it('fires on an Edit inside a worktree that lives outside the repo folder', () => {
    const wt = addWorktree(repo, join(dir, 'wt'));
    writeTranscript([edit(join(wt, 'seed.ts'))]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(true);
  });

  it('fires the other way round: a session run from the worktree that edits the main checkout', () => {
    const wt = addWorktree(repo, join(dir, 'wt'));
    writeTranscript([edit(join(repo, 'seed.ts'))]);
    expect(didWork(transcript, wt, wt, SESSION_START)).toBe(true);
  });

  it('does NOT fire on a scratch file beside the worktree', () => {
    addWorktree(repo, join(dir, 'wt'));
    writeTranscript([edit(join(dir, 'scratch.py'))]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  it('does NOT fire on a worktree of a different repo', () => {
    const elsewhere = addWorktree(otherRepo(), join(dir, 'other-wt'));
    writeTranscript([edit(join(elsewhere, 'seed.ts'))]);
    expect(didWork(transcript, repo, repo, SESSION_START)).toBe(false);
  });

  // Without the worktree, the last WORK in this leg is nothing, so a record from
  // before the edit reads as "already looked back" and the pass is skipped anyway.
  it('does not let a record from before a worktree edit settle the pass', () => {
    const wt = addWorktree(repo, join(dir, 'wt'));
    const tool = 'mcp__harbor__harbor_record_learning';
    writeRawTranscript([
      { message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: tool, input: {} }] } },
      {
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: false, content: 'Recorded as #lrn_a1b2c3 (GOTCHA).' }],
        },
      },
      { message: { role: 'assistant', content: [edit(join(wt, 'seed.ts'))] } },
    ]);
    expect(landedAfterWork(transcript, repo, repo)).toBe(false);
  });
});
