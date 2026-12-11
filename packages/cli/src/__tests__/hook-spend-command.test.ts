// Does a shell command spend pay-per-use model budget (`hooks/_spend-command.mjs`)? Imported
// in process from the source file. Scripts are read through a stand-in filesystem, so each
// case names exactly the files the command would reach.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type SpendIo, codeCallsClient, defaultIo, spendReason } from '../hooks/_spend-command.mjs';

const CWD = '/repo';

/** A filesystem holding only `files`, by absolute path. */
const fs = (files: Record<string, string>): SpendIo => ({ readText: (path) => files[path] ?? null });
const none = fs({});
const why = (command: string, io: SpendIo = none, cwd = CWD): string | null => spendReason(command, cwd, io);

describe('spendReason: what spends', () => {
  it.each([
    ['claude -p "summarise"', 'agent-run:claude'],
    ['cursor-agent --print hi', 'agent-run:cursor-agent'],
    ['codex exec "fix it"', 'agent-run:codex'],
    ['codex e "fix it"', 'agent-run:codex'],
    ['node bench.mjs --agent codex', 'agent-flag'],
    ['npx tsx run.ts --agent=claude', 'agent-flag'],
    ['node -e "import OpenAI from \'openai\'"', 'inline-client'],
    ['python3 -c "client.messages.create(model=x)"', 'inline-client'],
    ['node judge.mjs gpt-5-mini', 'model:gpt-5-mini'],
    ['node judge.mjs --model gpt-5-mini', 'model:--model'],
    ['python3 grade.py claude-sonnet-4-5', 'model:claude-sonnet-4-5'],
    ['node x.mjs --judge', 'model:--judge'],
    ['curl https://api.openai.com/v1/models', 'endpoint:api.openai.com'],
    ['node fetch.mjs https://api.anthropic.com/v1/messages', 'endpoint:api.anthropic.com'],
  ])('%s', (command, reason) => {
    expect(why(command)).toBe(reason);
  });

  it('reads an executed heredoc that calls a client', () => {
    expect(why("python3 - <<'PY'\nfrom openai import OpenAI\nOpenAI().chat.completions.create()\nPY")).toBe('inline-client');
  });

  it('follows a script and its imports, three deep', () => {
    const io = fs({
      '/repo/scripts/eval.ts': "import { run } from './lib/run';\nrun();",
      '/repo/scripts/lib/run.ts': "export * from '../core/index.js';",
      '/repo/scripts/core/index.ts': "import { generateText } from 'ai';\nexport const run = () => generateText({});",
    });
    expect(why('npx tsx scripts/eval.ts', io)).toBe('file:eval.ts');
    expect(why('cd scripts && npx tsx eval.ts', io)).toBe('file:eval.ts');
  });

  it('stops past three imports', () => {
    const io = fs({
      '/repo/a.mjs': "import './b.mjs';",
      '/repo/b.mjs': "import './c.mjs';",
      '/repo/c.mjs': "import './d.mjs';",
      '/repo/d.mjs': "import './e.mjs';",
      '/repo/e.mjs': "import OpenAI from 'openai';",
    });
    expect(why('node a.mjs', io)).toBeNull();
  });

  it('still spends with only one provider key unset', () => {
    expect(why('unset OPENAI_API_KEY; node x.mjs --model gpt-5')).toBe('model:--model');
  });

  it('reads a script run by its path, and a shell script that launches an agent', () => {
    const io = fs({
      '/repo/run.sh': '#!/bin/sh\n# claude -p in a comment\nnode ./tools/go.mjs\n',
      '/repo/tools/go.mjs': "const { spawn } = require('child_process'); spawn('claude', ['-p', 'x']);",
      '/repo/agent.sh': 'set -e\ncodex exec "work"\n',
    });
    expect(why('./run.sh', io)).toBe('file:run.sh');
    expect(why('bash agent.sh', io)).toBe('file:agent.sh');
  });

  it('expands a variable or HOME in the script path', () => {
    const io = fs({ [join(homedir(), 'bench', 'x.mjs')]: "import Anthropic from '@anthropic-ai/sdk';" });
    expect(why('node ~/bench/x.mjs', io)).toBe('file:x.mjs');
    expect(why('D=$HOME/bench; node $D/x.mjs', io)).toBe('file:x.mjs');
    expect(why('node $UNSET/x.mjs', io)).toBeNull();
  });

  it('reads a file written by a heredoc on the same line, not from disk', () => {
    expect(why("cat > judge.py <<'EOF'\nimport openai\nEOF\npython3 judge.py")).toBe('written-then-run:judge.py');
    expect(why("cat > plain.py <<'EOF'\nprint(1)\nEOF\npython3 plain.py")).toBeNull();
  });

  it('reads a runner handed a command, and a package script hop in its own folder', () => {
    const io = fs({ '/repo/scripts/x-eval.ts': 'await messages.create({})' });
    expect(why('node env-run.mjs backend npx tsx scripts/x-eval.ts', io)).toBe('file:x-eval.ts');
    const python = fs({ '/repo/inner.py': 'import anthropic' });
    expect(why('uv run python3 inner.py', python)).toBe('file:inner.py');
  });
});

describe('spendReason: what cannot spend', () => {
  it.each([
    'OPENAI_API_KEY=fake-key node judge.mjs --model gpt-5',
    'ANTHROPIC_API_KEY= claude-free-thing',
    'OPENAI_BASE_URL=http://127.0.0.1:9 node x.mjs --model gpt-5',
    'env -i node x.mjs --model gpt-5',
    // Both keys unset in one statement: once read as only the first (fixed with this test).
    'unset OPENAI_API_KEY ANTHROPIC_API_KEY; node x.mjs --model gpt-5',
    'unset OPENAI_API_KEY; unset ANTHROPIC_API_KEY; node x.mjs --model gpt-5',
    'env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY node x.mjs --model gpt-5',
    'node x.mjs --model gpt-5 --dry-run',
    'node x.mjs --estimate --model gpt-5',
    'claude -p --help',
    'claude --version',
    'codex login',
    'git commit -m "use gpt-5"',
    'echo api.openai.com',
    '',
  ])('%s', (command) => {
    expect(why(command)).toBeNull();
  });

  it('reads a server script as no run, and a missing script as nothing', () => {
    const io = fs({ '/repo/serve.mjs': "import OpenAI from 'openai';\ncreateServer(handler).listen(PORT);" });
    expect(why('node serve.mjs', io)).toBeNull();
    expect(why('node missing.mjs', io)).toBeNull();
  });

  it('skips stdin, eval, check, module and require flags when finding the script', () => {
    const io = fs({ '/repo/x.mjs': "import OpenAI from 'openai';" });
    expect(why('node --check x.mjs', io)).toBeNull();
    expect(why('python3 -m x.py', io)).toBeNull();
    expect(why('node -r ./x.mjs other.txt', io)).toBeNull();
    expect(why('node --inspect x.mjs', io)).toBe('file:x.mjs');
  });

  it('is null for a non-string', () => {
    expect(spendReason(undefined, CWD)).toBeNull();
  });
});

describe('codeCallsClient', () => {
  it('reads an import statement or a client call, not source text inside a block string', () => {
    expect(codeCallsClient("import OpenAI from 'openai'")).toBe(true);
    expect(codeCallsClient("const ai = await import('ai')")).toBe(true);
    expect(codeCallsClient("subprocess.run(['claude', '-p', 'x'])")).toBe(true);
    expect(codeCallsClient("args = ['codex', 'exec']")).toBe(true);
    expect(codeCallsClient('patch = """\nimport openai\n"""')).toBe(false);
    expect(codeCallsClient('const s = `import OpenAI from "openai"`')).toBe(false);
  });
});

describe('defaultIo', () => {
  it('reads a file, and nothing for a folder or a missing path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harbor-spend-io-'));
    try {
      writeFileSync(join(dir, 'a.mjs'), 'text');
      mkdirSync(join(dir, 'sub'));
      expect(defaultIo.readText(join(dir, 'a.mjs'))).toBe('text');
      expect(defaultIo.readText(join(dir, 'sub'))).toBeNull();
      expect(defaultIo.readText(join(dir, 'nope'))).toBeNull();
      writeFileSync(join(dir, 'judge.mjs'), "import OpenAI from 'openai';");
      expect(spendReason('node judge.mjs', dir)).toBe('file:judge.mjs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
