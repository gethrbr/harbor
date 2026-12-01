// Live changes: work that lands outside the repo and stays there, such as a DNS
// record, a secret or a deploy setting.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { codexMcpItem, recordCallEvents } from './_capture-pass.mjs';
import { normalizeEntry } from './_citations.mjs';
import { entryWithinWindow, shellCommands, transcriptEntries } from './_session-work.mjs';
import { parseTranscriptLine } from './_transcript.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Live changes: work that lands outside the repo and stays there. A leg that changed how a
// live system is set up (a DNS record, a secret, an SSM parameter) is substantive on its own,
// whoever ran it: the agent's shell, the person's `!` lines where the host records them, and
// MCP calls to the same providers. Setup only: a merge, release or deploy trigger ships code
// whose decisions are in its pull request, so counting it would only add passes answered `Done.`.

/**
 * Cloud and infrastructure tools: a subcommand of one of these that is, or starts
 * with, one of `LIVE_VERBS` changes how something outside the repo is set up.
 */
const LIVE_CLIS = new Set([
  'aws', 'gcloud', 'gsutil', 'az', 'doctl', 'hcloud', 'oci',
  'fly', 'flyctl', 'vercel', 'netlify', 'wrangler', 'heroku', 'railway', 'render', 'supabase', 'firebase',
  'kubectl', 'helm', 'terraform', 'tofu', 'terragrunt', 'pulumi', 'cdk', 'sam', 'serverless', 'sls', 'eksctl',
  'gh', 'glab', 'stripe', 'doppler', 'vault',
]);

/**
 * What a live subcommand is or starts with: `put` in `aws ssm put-parameter`, `set` in
 * `heroku config:set`.
 *
 * Two kinds of verb are left out on purpose: delivery (`deploy`, `merge`, `publish`, `push`,
 * `rerun`, `rollback`), for the reason in the header above, and running something rather than
 * setting it up (`run`, `start`, `stop`, `restart`, `invoke`, `send`).
 */
const LIVE_VERBS = new Set([
  'create', 'delete', 'destroy', 'put', 'set', 'unset', 'update', 'upgrade', 'apply', 'import', 'scale',
  'autoscale', 'patch', 'replace', 'remove', 'rm', 'mb', 'rb', 'add', 'attach', 'detach', 'enable', 'disable',
  'change', 'modify', 'register', 'deregister', 'terminate', 'up', 'write', 'rotate', 'revoke', 'authorize',
  'associate', 'disassociate', 'restore', 'edit', 'rename', 'archive', 'transfer', 'allocate', 'install',
  'uninstall', 'taint', 'untaint', 'label', 'annotate', 'drain', 'cordon', 'uncordon', 'expose',
]);

/**
 * `gh` and `glab` groups that hold the code's own flow or content, not a system's
 * setup: `gh pr create` and `gh release create` are how code ships. Before this
 * list, `gh pr create` and `gh pr edit` were 67 of the 105 live changes found in
 * 295 sessions, and every one was a code session.
 */
const GIT_HOST_CONTENT = new Set(['pr', 'mr', 'issue', 'release', 'gist', 'label', 'discussion', 'project', 'codespace', 'run', 'cache']);

/**
 * A subcommand that only reads. The scan stops at one, so a flag's value after it
 * is never taken for a verb: `gh run list --workflow deploy` names a workflow
 * called `deploy`, it does not deploy.
 */
const READ_VERBS = new Set([
  'get', 'list', 'ls', 'describe', 'show', 'view', 'status', 'watch', 'logs', 'log', 'tail', 'diff', 'plan',
  'preview', 'validate', 'inspect', 'cat', 'info', 'search', 'history', 'top', 'explain', 'wait', 'whoami',
  'version', 'help', 'check', 'test', 'lint', 'fmt', 'output', 'print', 'open', 'browse', 'download', 'pull',
  'fetch', 'query', 'read', 'export',
]);

/** The tool's own setup on this machine, not a live system: `aws configure set`, `gh auth login`. */
const LOCAL_SUBCOMMANDS = new Set([
  'config', 'configure', 'auth', 'login', 'logout', 'account', 'profile', 'completion', 'init', 'link',
  'unlink', 'extension', 'extensions', 'plugin', 'plugins', 'components',
]);

/** Words in front of the real command: `sudo`, `env`, shell keywords inside a loop. */
const COMMAND_PREFIXES = new Set(['sudo', 'env', 'time', 'command', 'exec', 'nohup', 'do', 'then', 'else', 'if', 'while', 'until', '!']);

/** `npx vercel`, `pnpm dlx wrangler`: a runner, and then the tool it runs. */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const RUNNER_SUBCOMMANDS = new Set(['dlx', 'exec', 'x']);

/** Positional words read after the tool before giving up: `gcloud secrets versions add` is four. */
const LIVE_SCAN_WORDS = 4;

/**
 * A heredoc's body, kept out of the scan: a doc written through `cat > f <<'EOF'`
 * that quotes `gh secret set` ran nothing. The rest of the opening line stays,
 * because `cat <<EOF | kubectl apply -f -` does run something.
 */
const HEREDOC_BODY = /(?<!<)<<(?!<)-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n(?:(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)|[\s\S]*$)/g;

/** `gh api` writes when it is told a method other than GET, or handed fields (its default is then POST). */
const GH_API_METHOD = /(?:^|\s)(?:-X|--method)[\s=]*['"]?(POST|PUT|PATCH|DELETE)\b/i;
const GH_API_GET = /(?:^|\s)(?:-X|--method)[\s=]*['"]?GET\b/i;
const GH_API_FIELDS = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:\s|=)/;

/**
 * The live change one shell command made, as a key like `gh secret set`, or `null`.
 *
 * The key stops at the verb, which is what keeps the hint secret-safe: a value comes after the
 * verb (`fly secrets set KEY=VALUE`, `--value ...`). Words that are not plain identifiers
 * (`owner/repo`, `KEY=VALUE`) are dropped as well. Exported for the tests.
 *
 * @param {unknown} command
 * @returns {string|null}
 */
export function liveCommandKey(command) {
  if (typeof command !== 'string' || command === '') return null;
  const flat = command.replace(HEREDOC_BODY, (_match, _quote, tag, rest) => `<<${tag}${rest}`);
  for (const link of flat.split(/&&|\|\||[;|\n]/)) {
    const key = liveLinkKey(link);
    if (key !== null) return key;
  }
  return null;
}

/** One link of a shell chain, read as a live change or not. */
function liveLinkKey(link) {
  // A subshell or group opens and closes around the link: `(cd infra && terraform apply)`.
  const tokens = link
    .replace(/^[\s({]+/, '')
    .replace(/[\s)}]+$/, '')
    .split(/\s+/)
    .filter((token) => token !== '');
  let at = 0;
  while (at < tokens.length) {
    const token = tokens[at];
    if (COMMAND_PREFIXES.has(token) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      at += 1;
    } else if (RUNNERS.has(token)) {
      at += 1;
      while (tokens[at]?.startsWith('-')) at += 1;
    } else if ((token === 'npm' || token === 'pnpm' || token === 'yarn') && RUNNER_SUBCOMMANDS.has(tokens[at + 1])) {
      at += 2;
      while (tokens[at]?.startsWith('-')) at += 1;
    } else {
      break;
    }
  }
  if (at >= tokens.length) return null;
  const cli = basename(tokens[at]);
  if (!LIVE_CLIS.has(cli)) return null;
  const rest = tokens.slice(at + 1);
  if (rest.includes('--dry-run') || rest.includes('--dryrun')) return null;
  const words = rest.filter((token) => !token.startsWith('-'));
  const key = [cli];
  for (let index = 0; index < Math.min(words.length, LIVE_SCAN_WORDS); index += 1) {
    const word = words[index];
    if (/^[a-z][a-z0-9:_.-]*$/.test(word)) key.push(word);
    if (index === 0 && LOCAL_SUBCOMMANDS.has(word)) return null;
    if (index === 0 && (cli === 'gh' || cli === 'glab') && GIT_HOST_CONTENT.has(word)) return null;
    if (cli === 'gh' && index === 0 && word === 'api') {
      const line = rest.join(' ');
      const method = line.match(GH_API_METHOD)?.[1];
      if (method) return `gh api ${method.toUpperCase()}`;
      // GraphQL always posts its fields; only a mutation writes.
      if (words[1] === 'graphql') return /\bmutation\b/.test(line) ? 'gh api graphql mutation' : null;
      return GH_API_FIELDS.test(line) && !GH_API_GET.test(line) ? 'gh api POST' : null;
    }
    const verdict = subcommandVerdict(word);
    if (verdict === 'live') return key.join(' ');
    if (verdict === 'read') return null;
  }
  return null;
}

/**
 * One subcommand word: `live`, `read`, or `null` when it is neither (a service
 * name like `ssm`, a resource like `secrets`). Whole words first, then the first
 * part of a dashed operation (`put-parameter`, never `describe-update-actions`)
 * and any part of a coloned one (`config:set`, `apps:destroy`).
 */
function subcommandVerdict(word) {
  if (LIVE_VERBS.has(word)) return 'live';
  if (READ_VERBS.has(word)) return 'read';
  const dashed = word.split('-');
  if (dashed.length > 1) {
    if (LIVE_VERBS.has(dashed[0])) return 'live';
    if (READ_VERBS.has(dashed[0])) return 'read';
  }
  const coloned = word.split(':');
  if (coloned.length > 1) {
    if (coloned.some((part) => LIVE_VERBS.has(part))) return 'live';
    if (coloned.some((part) => READ_VERBS.has(part))) return 'read';
  }
  return null;
}

/** Claude Code's frame for a `!` line, which Copilot's `tool.user_requested` is translated into. */
const BASH_INPUT = /^\s*<bash-input>([\s\S]*?)<\/bash-input>/;
/**
 * Codex's frame for a `!` line (`codex-rs/core/src/context/user_shell_command.rs`).
 * Anchored, like `BASH_INPUT`: the frame is the whole message, so one quoted
 * inside other text (a served block, a paste) is not the person running it.
 */
const CODEX_USER_SHELL = /^\s*<user_shell_command>\s*<command>\s*([\s\S]*?)\s*<\/command>/;

/**
 * The shell commands the person ran by hand in this record: a `!` line.
 *
 * These are the strongest live changes in a transcript, and every other reader skips them as
 * the host talking (`isHostLine`): a session that hands the person a `!` line for a deploy, DNS
 * record or secret shows the change only here. Codex writes its `!` twice, as a frame the model
 * reads and as a `CommandExecution` item with `source: user_shell`; both are read.
 *
 * @param {unknown} entry one parsed transcript record.
 * @returns {string[]}
 */
function personShellCommands(entry) {
  const commands = [];
  const message = normalizeEntry(entry);
  if (message?.role === 'user') {
    const text = message.blocks
      .filter((b) => (b?.type === 'text' || b?.type === 'input_text') && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
    const framed = text.match(BASH_INPUT) ?? text.match(CODEX_USER_SHELL);
    if (framed) commands.push(framed[1]);
  }
  const item = entry?.payload?.type === 'item_completed' ? entry.payload.item : null;
  if (item?.type === 'CommandExecution' && item.source === 'user_shell') {
    const argv = item.command;
    if (typeof argv === 'string') commands.push(argv);
    // `["/bin/zsh", "-lc", "<the line>"]`: the line is the last word.
    else if (Array.isArray(argv) && typeof argv[argv.length - 1] === 'string') commands.push(argv[argv.length - 1]);
  }
  return commands;
}

/**
 * Providers an MCP server can change live, matched against the words of its
 * name (`cloudflare-dns`, `aws_api`). Content servers (Notion, Gmail, a docs
 * tool, the browser) are absent on purpose: a page written is not a system changed.
 */
const LIVE_MCP_PROVIDERS = new Set([
  'aws', 'gcp', 'gcloud', 'azure', 'cloudflare', 'vercel', 'netlify', 'fly', 'flyio', 'heroku', 'railway',
  'render', 'supabase', 'firebase', 'digitalocean', 'kubernetes', 'k8s', 'helm', 'terraform', 'pulumi',
  'github', 'gitlab', 'posthog', 'sentry', 'stripe', 'neon', 'launchdarkly', 'datadog', 'planetscale',
  'upstash', 'hetzner',
]);

/**
 * `createDnsRecord`, `create_dns_record`, `insight-create` → lower-case words.
 * Camel case splits only for a tool: a server named `PostHog` is one word.
 */
function identifierWords(name, { camel = true } = {}) {
  const spaced = camel ? String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2') : String(name);
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
}

/** The MCP calls in one record, in each host's spelling: `{server, tool, input}`. */
function mcpCalls(entry) {
  const calls = [];
  const content = entry?.message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;
      // Cursor routes MCP through one tool that names the real one in its input.
      if (block.name === 'CallDynamicTool') {
        calls.push({ server: block.input?.namespace, tool: block.input?.toolName, input: block.input?.arguments });
        continue;
      }
      const claude = block.name.match(/^mcp__(.+?)__(.+)$/);
      if (claude) {
        calls.push({ server: claude[1], tool: claude[2], input: block.input });
        continue;
      }
      // An older Cursor joins server and tool with `_`, so the split is not knowable.
      const cursor = block.name.match(/^mcp_(.+)$/);
      if (cursor) calls.push({ server: cursor[1], tool: cursor[1], input: block.input });
    }
  }
  const payload = entry?.payload;
  const item = codexMcpItem(payload);
  if (item !== null) calls.push({ server: item.server, tool: item.tool, input: item.arguments });
  if (payload?.type === 'mcp_tool_call_end') {
    const invocation = payload.invocation;
    calls.push({ server: invocation?.server, tool: invocation?.tool, input: invocation?.arguments });
  }
  return calls;
}

/**
 * Words in a git host's MCP tool that name the code's flow or content, the MCP
 * twin of `GIT_HOST_CONTENT`: `create_pull_request`, `add_issue_comment`,
 * `create_or_update_file`.
 */
const MCP_CONTENT_WORDS = new Set([
  'pull', 'pr', 'mr', 'issue', 'issues', 'comment', 'comments', 'review', 'release', 'gist', 'discussion',
  'label', 'labels', 'file', 'files', 'branch', 'commit',
]);

/**
 * Does this tool or operation name change setup? A live verb, and no read and no
 * content word anywhere in it, because providers put the action at either end:
 * GitHub's `list_label_ids` reads, PostHog's `change-feed-list` reads.
 */
function liveOperationName(name) {
  const words = identifierWords(name);
  if (words.some((word) => READ_VERBS.has(word) || MCP_CONTENT_WORDS.has(word))) return false;
  return words.some((word) => LIVE_VERBS.has(word));
}

/**
 * The live change one MCP call made, as `<server> <tool>`, or `null`.
 *
 * A live provider's server and a live operation name (`liveOperationName`). An
 * `exec`-style tool names its operation in a `command` argument instead
 * (PostHog's `call insight-create {…}`), so that is read the same way.
 */
function liveMcpKey(call) {
  if (typeof call.server !== 'string' || typeof call.tool !== 'string') return null;
  if (!identifierWords(call.server, { camel: false }).some((word) => LIVE_MCP_PROVIDERS.has(word))) return null;
  if (liveOperationName(call.tool)) return `${call.server} ${call.tool}`;
  let input = call.input;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  const command = input?.command;
  if (typeof command !== 'string') return null;
  // The operation is in the first two words (`call insight-create`); what follows
  // is its JSON body, whose keys are not verbs.
  for (const token of command.trim().split(/\s+/).slice(0, 2)) {
    if (/^[A-Za-z][\w-]*$/.test(token) && liveOperationName(token)) return `${call.server} ${token}`;
  }
  return null;
}

/**
 * Every live change one transcript record made, as keys (`liveCommandKey`), on every host: the
 * agent's shell, the person's own `!` lines, and MCP calls.
 *
 * A failed command still counts: nothing here says the change went through (Cursor writes no
 * results, Codex no exit status), and a leg that tried a DNS change is usually one that settled why.
 *
 * @param {unknown} entry one parsed transcript record.
 * @returns {string[]}
 */
export function liveChanges(entry) {
  const keys = [];
  for (const command of [...shellCommands(entry), ...personShellCommands(entry)]) {
    const key = liveCommandKey(command);
    if (key !== null) keys.push(key);
  }
  for (const call of mcpCalls(entry)) {
    const key = liveMcpKey(call);
    if (key !== null) keys.push(key);
  }
  return keys;
}

/**
 * Did this leg change a live system? The substance gate's third arm, beside the repo arms and
 * the conversation arm. Windowed by `sinceMs` exactly as they are.
 *
 * @param {string} transcriptPath
 * @param {number} [sinceMs] window start; defaults to the whole transcript.
 * @returns {boolean}
 */
export function sessionChangedLiveSystems(transcriptPath, sinceMs) {
  for (const entry of transcriptEntries(transcriptPath)) {
    if (!entryWithinWindow(entry, sinceMs)) continue;
    if (liveChanges(entry).length > 0) return true;
  }
  return false;
}

/**
 * The first live change at or after `sinceMs` that no record followed, read from byte `fromByte` on.
 *
 * A settled latch reads this so a live change made after the pass is still asked about
 * (`rearmCaptureMarker`). Only the new bytes are read, so a settled session stays cheap. A
 * record with no time cannot be placed after the pass, so Cursor never re-opens this way.
 *
 * @param {string} transcriptPath
 * @param {unknown} fromByte where the last call stopped; anything unusable reads from 0.
 * @param {number} sinceMs the pass's `firedAt`.
 * @returns {{at: number|null, scannedTo: number}} the change's time (or null), and where the next call starts.
 */
export function liveChangeAfter(transcriptPath, fromByte, sinceMs) {
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = statSync(transcriptPath).size;
        // A transcript shorter than the offset is a different file: read it from the top.
    const start = Number.isInteger(fromByte) && fromByte >= 0 && fromByte <= size ? fromByte : 0;
    if (size === start) return { at: null, scannedTo: start };
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const end = buffer.lastIndexOf(0x0a);
    if (end === -1) return { at: null, scannedTo: start };
    const scannedTo = start + end + 1;
    let unrecordedAt = null;
    const pending = new Set();
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (line.trim() === '') continue;
      let entry;
      try {
        entry = parseTranscriptLine(line);
      } catch {
        continue;
      }
      if (entry === null || !entryWithinWindow(entry, sinceMs)) continue;
      if (unrecordedAt === null && liveChanges(entry).length > 0) unrecordedAt = Date.parse(entry.timestamp);
      // The same pairing `recordLandedAfterWork` does: a result counts only for a call it saw.
      for (const event of recordCallEvents(entry)) {
        if (event.kind === 'call') {
          pending.add(event.id);
          continue;
        }
        if (event.kind === 'result') {
          if (!pending.has(event.id)) continue;
          pending.delete(event.id);
        }
        if (!event.failed) unrecordedAt = null;
      }
    }
    return { at: unrecordedAt, scannedTo };
  } catch {
    return { at: null, scannedTo: Number.isInteger(fromByte) ? fromByte : 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
