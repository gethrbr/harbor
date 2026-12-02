// The same ladder, pointed at MCP tool calls.
//
// A rule on `gh pr merge` stops the shell route; this covers the same merge through an MCP
// server. Each host's pre-tool hook sees the call before the host's own approval step:
//
//     Claude Code, Codex   tool_name `mcp__<server>__<tool>`
//     Cursor               tool_name `MCP:<tool>`, no server (`beforeMCPExecution` has the
//                          `url` or `command`, which rule B reads)
//     Copilot CLI          tool_name `<server>-<tool>`
//
// A rule keys on the tool name; the server is an optional qualifier, skipped where the host
// names none. Arguments are read here and never leave; the fire records only the tool name.

import { readFileSync } from 'node:fs';

import { allRules, allowedMode, exceptionFields, localOverrides, modeOf, recordFire, ruleLayers, settle } from './_guardrail.mjs';
import { refusalCode } from './_allow-once.mjs';
import { copilotMcpConfigPath, hostIsCopilot, stripJsonComments } from './_shared.mjs';
import { cursorServerIdentity, unapprovedServer } from './_mcp-approved.mjs';

/**
 * One MCP tool call, from what the host sent, or `null` when it is not one.
 *
 * The server is everything between `mcp__` and the NEXT `__`, so a tool name that
 * itself contains `__` keeps it. A server key containing `__` would be split wrongly;
 * none of the hosts' own examples have one, and the rule still matches on the tool.
 */
export function mcpCallOf(toolName, toolInput) {
  if (typeof toolName !== 'string') return null;
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice('mcp__'.length);
    const cut = rest.indexOf('__');
    if (cut <= 0 || cut + 2 >= rest.length) return null;
    return { server: rest.slice(0, cut), tool: rest.slice(cut + 2), input };
  }
  if (toolName.startsWith('MCP:') && toolName.length > 'MCP:'.length) {
    return { server: null, tool: toolName.slice('MCP:'.length), input };
  }
  if (hostIsCopilot()) return copilotMcpCall(toolName, input);
  return null;
}

/**
 * Copilot's spelling: `<server>-<tool>`, e.g. `probe-probe_echo`.
 *
 * The hyphen is ambiguous, because server names carry hyphens too (`github-mcp-server`).
 * A configured server is matched by its full name first, longest wins; otherwise the split
 * is at the last hyphen, because a tool name is the snake_case half. A hyphenated tool on an
 * unconfigured server splits wrong and its rule does not match (fails open). Only under
 * Copilot (`hostIsCopilot`): a hyphen in another host's tool name is no sign of MCP.
 */
function copilotMcpCall(toolName, input) {
  if (toolName.startsWith('mcp_')) {
    const vscode = vscodeMcpCall(toolName.slice('mcp_'.length), input);
    if (vscode !== null) return vscode;
  }
  const cut = toolName.lastIndexOf('-');
  if (cut <= 0 || cut === toolName.length - 1) return null;
  for (const server of copilotServerNames()) {
    if (toolName.length > server.length + 1 && toolName.startsWith(`${server}-`)) {
      return { server, tool: toolName.slice(server.length + 1), input };
    }
  }
  return { server: toolName.slice(0, cut), tool: toolName.slice(cut + 1), input };
}

/**
 * VS Code's spelling: `mcp_<prefix>_<tool>`, for its agent mode, which runs Copilot's hook
 * file. The prefix is the name the server reports (`harbor` for Harbor's), else its config
 * label, lowercased, runs outside `[a-z0-9_.-]` turned to `_`, cut to 13 characters, and
 * numbered from 2 when two servers share it; the tool has `.` turned to `_`.
 *
 * The underscore is ambiguous. A configured server's prefix is tried first, longest wins;
 * otherwise the split is at the first underscore. A prefix keeps hyphens
 * (`mcp_github-mcp-se_merge_pull_request`), so this is read before the CLI's hyphen split.
 * `null` when it cannot be split at all.
 */
function vscodeMcpCall(rest, input) {
  for (const server of copilotServerNames()) {
    const prefix = server.toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').slice(0, 13);
    if (!rest.startsWith(prefix)) continue;
    const numbered = /^\d*_/.exec(rest.slice(prefix.length));
    const at = prefix.length + (numbered?.[0].length ?? 0);
    if (numbered !== null && at < rest.length) return { server, tool: rest.slice(at), input };
  }
  const cut = rest.indexOf('_');
  if (cut <= 0 || cut === rest.length - 1) return null;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 1), input };
}

/** Copilot's built-in GitHub server, which no config file names. */
const COPILOT_BUILTIN_SERVERS = ['github-mcp-server'];

/**
 * The MCP servers Copilot was told about in its own `mcp-config.json`, plus its
 * built-in one, longest first so `github-mcp-server` wins over a server named `github`.
 * An unreadable file names none; the last-hyphen split still answers.
 *
 * Read once per path: one MCP call asks `mcpCallOf` up to four times (the record
 * check, the harbor_* refusal, the arm and `observeMcpCall`), and a hook process
 * answers one call. Keyed on the path, which a test moves with `COPILOT_HOME`.
 */
let serverNamesRead = null;

function copilotServerNames() {
  const path = copilotMcpConfigPath();
  if (serverNamesRead?.path === path) return serverNamesRead.names;
  let configured = [];
  try {
    const root = JSON.parse(stripJsonComments(readFileSync(path, 'utf8')));
    const servers = root?.mcpServers;
    if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
      configured = Object.keys(servers).filter((name) => name !== '');
    }
  } catch {
    // No file, or not one we can read: the built-in name and the split remain.
  }
  const names = [...new Set([...configured, ...COPILOT_BUILTIN_SERVERS])].sort((a, b) => b.length - a.length);
  serverNamesRead = { path, names };
  return names;
}

/** The statements that only read. Anything else an `execute_sql` call runs may write. */
const READ_STATEMENTS = new Set(['select', 'explain', 'show']);

/** A character that continues an identifier, so a `$` or an `E` after it is not a quote. */
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-￿]/;

/** A dollar-quote opener, `$$` or `$tag$`, read at one position. */
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

/**
 * The index of the quote that closes a quoted run starting at `from`, or -1 when it
 * never closes. A doubled quote is an escaped one; with `backslashes`, so is `\` plus
 * any character.
 */
function closingQuote(sql, from, quote, backslashes) {
  let i = from;
  while (i < sql.length) {
    const ch = sql[i];
    if (backslashes && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] !== quote) return i;
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * The SQL with every string, quoted identifier and comment blanked to `''`, `""` or a
 * space, so what is left is the statement's own words and punctuation. `null` when a
 * quote, dollar-quote or block comment never closes: the server would read that some
 * other way than we did, so the caller treats it as a write.
 *
 * One pass that knows its context, because a regex cannot tell a `--` inside a string from
 * a comment. `plainBackslashes` reads `'...'` with backslash escapes, as a server with
 * `standard_conforming_strings = off` does; `writesSql` scans both ways.
 */
function scrubSql(sql, plainBackslashes) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    const prev = i > 0 ? sql[i - 1] : '';
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      out += ' ';
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      // Postgres nests block comments, so `/* a /* b */ c */` is one comment.
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      if (depth > 0) return null;
      out += ' ';
      continue;
    }
    if (ch === "'") {
      // `E'...'` takes backslash escapes; the `E` is a prefix only at a token's start.
      const escaped = (prev === 'E' || prev === 'e') && !IDENT_CHAR.test(i > 1 ? sql[i - 2] : '');
      const end = closingQuote(sql, i + 1, "'", escaped || plainBackslashes);
      if (end === -1) return null;
      out += "''";
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      const end = closingQuote(sql, i + 1, '"', false);
      if (end === -1) return null;
      out += '""';
      i = end + 1;
      continue;
    }
    if (ch === '$' && !IDENT_CHAR.test(prev)) {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(sql);
      if (tag !== null) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        if (end === -1) return null;
        out += "''";
        i = end + tag[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Whether an EXPLAIN runs the statement it explains: `ANALYZE` (or `ANALYSE`) among its
 * options, in the parenthesised form or the older bare-word one.
 */
function explainRuns(rest) {
  const listed = /^\s*\(([^)]*)\)/.exec(rest);
  if (listed !== null) return /\banaly[sz]e\b/i.test(listed[1]);
  const bare = /^(?:\s*(?:analy[sz]e|verbose)\b)*/i.exec(rest)[0];
  return /analy[sz]e/i.test(bare);
}

/** One reading of the scrubbed SQL: does it do anything but read? */
function scrubbedWrites(scrubbed) {
  // Anything but whitespace or another `;` after a terminator is a second statement.
  if (/;\s*[^;\s]/.test(scrubbed)) return true;
  // Opening parentheses carry no verb of their own.
  const first = /^[\s(]*([A-Za-z]+)/.exec(scrubbed);
  if (first === null) return true;
  const verb = first[1].toLowerCase();
  if (!READ_STATEMENTS.has(verb)) return true;
  const rest = scrubbed.slice(first.index + first[0].length);
  if (verb === 'select') return /\binto\b/i.test(rest);
  if (verb === 'explain') return explainRuns(rest);
  return false;
}

/**
 * Whether this SQL may change the database.
 *
 * "Starts with SELECT" is not enough: `SELECT 1; DROP TABLE users` does. A statement after
 * a `;` makes the call a write, and so do `SELECT ... INTO` and `EXPLAIN ANALYZE`. `WITH`
 * counts as a write on purpose: `WITH gone AS (DELETE ...)` is a write spelled like a read.
 *
 * Fails closed: SQL this cannot classify (no leading verb, a quote or comment that never
 * closes) is a write. No SQL at all is not. A SELECT can still call a function with side
 * effects (`nextval`); a read-only role is the real boundary.
 */
export function writesSql(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') return false;
  for (const plainBackslashes of [false, true]) {
    const scrubbed = scrubSql(sql, plainBackslashes);
    if (scrubbed === null || scrubbedWrites(scrubbed)) return true;
  }
  return false;
}

/**
 * The SQL an MCP database tool was handed. Postgres MCP Pro calls the argument `sql`;
 * Supabase's server calls it `query`.
 */
function sqlOf(input) {
  if (typeof input.sql === 'string') return input.sql;
  if (typeof input.query === 'string') return input.query;
  return null;
}

/**
 * An MCP matcher: `{ id, mcpTool, mcpServer?, writesSql? }`.
 *
 *   • `mcpTool`    the tool's own name, exactly as its server declares it.
 *   • `mcpServer`  the server key it was installed under. Checked where the host names
 *                  one (Claude Code, Codex); Cursor never does, so there it is skipped.
 *   • `writesSql`  match only when the call's SQL may write (`writesSql` above). A call
 *                  carrying no SQL argument does not match.
 */
export function mcpMatches(matcher, call) {
  if (!matcher || !call || typeof matcher.mcpTool !== 'string') return false;
  if (matcher.mcpTool !== call.tool) return false;
  if (typeof matcher.mcpServer === 'string' && call.server !== null && matcher.mcpServer !== call.server) {
    return false;
  }
  if (matcher.writesSql === true && !writesSql(sqlOf(call.input))) return false;
  return true;
}

/**
 * The ready-made MCP guardrails. Each is a catalog entry and matches nothing until a rule
 * names its id, as the command and file candidates do.
 *
 * Every tool name is the one its server declares (GitHub, Linear, Supabase, Postgres MCP
 * Pro, the reference Slack server): a name no server declares would match nothing while
 * reading as protection. The backend catalog carries the same list
 * (`guardrail-catalog-parity.test.ts`).
 */
export const MCP_CANDIDATES = [
  { id: 'mcp-github-merge-pull-request', mcpTool: 'merge_pull_request' },
  { id: 'mcp-github-delete-repository', mcpTool: 'delete_repository' },
  { id: 'mcp-github-delete-file', mcpTool: 'delete_file' },
  { id: 'mcp-linear-delete-comment', mcpTool: 'delete_comment' },
  // Postgres MCP Pro and Supabase both name their SQL tool `execute_sql`.
  { id: 'mcp-sql-write', mcpTool: 'execute_sql', writesSql: true },
  { id: 'mcp-supabase-apply-migration', mcpTool: 'apply_migration' },
  { id: 'mcp-supabase-delete-branch', mcpTool: 'delete_branch' },
  { id: 'mcp-slack-post-message', mcpTool: 'slack_post_message' },
];

/**
 * The shipped MCP candidates with this machine's rules applied: the third family,
 * routed the way the other two are, by the predicate a rule carries.
 *
 * A rule carrying `mcpTool` AND `program` or `pathGlob` is claimed by no family,
 * here or in the other two: one row refusing one call twice is the failure, and
 * neither reading is a safe guess.
 */
export function effectiveMcpCandidates(candidates = MCP_CANDIDATES, rules = allRules()) {
  const usable = (Array.isArray(rules) ? rules : []).filter(
    (r) => r && typeof r.id === 'string' && r.id !== ''
  );
  if (usable.length === 0) return [];

  const byId = new Map(usable.map((r) => [r.id, r]));
  const merged = candidates.map((c) => {
    const rule = byId.get(c.id);
    if (!rule) return null;
    byId.delete(c.id);
    const next = { ...c, ...rule };
    return { ...next, mode: allowedMode(next, rule.mode) };
  }).filter((c) => c !== null);

  for (const rule of byId.values()) {
    const tool = typeof rule.mcpTool === 'string' && rule.mcpTool !== '';
    // Harbor Guard rule B: an approved-server list (`_mcp-approved.mjs`) is this family too.
    const approved = Array.isArray(rule.mcpApproved);
    if (tool === approved) continue;
    if (typeof rule.program === 'string' && rule.program !== '') continue;
    if (Array.isArray(rule.pathGlob) && rule.pathGlob.length > 0) continue;
    merged.push({ ...rule, mode: allowedMode(rule, rule.mode) });
  }
  return merged;
}

/**
 * Count one MCP tool call, and say whether anything asks to stop it.
 *
 * Fails open in every direction, like `observeCommand`. The ledger row's `program` is the
 * tool name the host sent and `via` is `mcp`; there is no `argv`, since the arguments may be
 * private and are never written down. `record: false` decides without writing the fire.
 * `cwd` places the repo whose `.mcp.json` names a server, for rule B.
 */
export function observeMcpCall(toolName, toolInput, sessionId, originUrl, options = {}) {
  try {
    const call = mcpCallOf(toolName, toolInput);
    if (call === null) return { fired: 0, blocking: null };
    // Same Space rule as the other two families: only this repo's Space joins.
    const layers = ruleLayers(originUrl);
    const active = effectiveMcpCandidates(MCP_CANDIDATES, allRules(originUrl, layers));
    const matched = active.flatMap((c) => {
      if (!Array.isArray(c.mcpApproved)) return mcpMatches(c, call) ? [c] : [];
      // Rule B: the refusal names the server it stopped, by what it is, never the arguments.
      const identity = unapprovedServer(c, call, options.cwd);
      return identity === null ? [] : [notApproved(c, `${identity} (server "${call.server}")`, identity)];
    });
    return settleAndRecord(matched, toolName, sessionId, originUrl, localOverrides(layers), options);
  } catch {
    // best-effort: fail open, exactly like everything else on this path.
    return { fired: 0, blocking: null };
  }
}

/**
 * Rule B on Cursor, from its `beforeMCPExecution` event (`cursorServerIdentity`).
 *
 * Rule B only. Cursor sends the same call to `preToolUse` as `MCP:<tool>` first, and
 * the tool-name rules already ran there; running them again would count one call twice.
 * The fire and the code name the call `MCP:<tool>`, as that event does, so the page and
 * `harbor allow-once` see one spelling per call.
 */
export function observeCursorMcpExecution(input, sessionId, originUrl, options = {}) {
  try {
    const tool = typeof input?.tool_name === 'string' ? input.tool_name : '';
    if (tool === '') return { fired: 0, blocking: null };
    const toolName = `MCP:${tool}`;
    const layers = ruleLayers(originUrl);
    const lists = effectiveMcpCandidates(MCP_CANDIDATES, allRules(originUrl, layers)).filter((c) => Array.isArray(c.mcpApproved));
    if (lists.length === 0) return { fired: 0, blocking: null };
    const identity = cursorServerIdentity(input, options.cwd);
    const call = { server: 'cursor', tool };
    const matched = lists.flatMap((c) => (unapprovedServer(c, call, options.cwd, () => identity) === null ? [] : [notApproved(c, identity, identity)]));
    return settleAndRecord(matched, toolName, sessionId, originUrl, localOverrides(layers), options);
  } catch {
    return { fired: 0, blocking: null };
  }
}

/**
 * A rule-B match, its refusal naming the server it stopped.
 *
 * `server` joins the refusal's code: a lift is for this tool on this server. Keyed on the
 * tool alone, `harbor allow-once` for Linear's `list_issues` would also let any other
 * server's `list_issues` through.
 */
function notApproved(candidate, label, server) {
  const title = typeof candidate.why === 'string' && candidate.why !== '' ? candidate.why : 'Only approved MCP servers run';
  return { ...candidate, why: `${title}: ${label} is not on the approved list`, approvalServer: server };
}

/**
 * What a fire names. A rule-B fire names the server it stopped, by what it is, since that is
 * what the list approves and what the page offers to approve; the tool is in the refusal.
 * Past the wire's 80 characters the name is cut with `…`, which approves nothing.
 */
function firedProgram(candidate, toolName) {
  if (typeof candidate.approvalServer !== 'string' || candidate.approvalServer === '') return toolName;
  const server = candidate.approvalServer;
  return server.length <= 80 ? server : `${server.slice(0, 79)}…`;
}

/** The matched rules' one decision, and a fire per rule (unless `record: false`). */
function settleAndRecord(candidates, toolName, sessionId, originUrl, overrides, options) {
  const record = options.record !== false;
  const matched = candidates.map((candidate) => {
    const mode = modeOf(candidate);
    // Round 6: the code names this rule refusing this tool (and, for rule B, this server).
    // The arguments stay out of it, as they stay out of everything else here.
    const subject = typeof candidate.approvalServer === 'string' ? `${toolName} on ${candidate.approvalServer}` : toolName;
    return { candidate, mode, subject, code: mode === 'observe' ? null : refusalCode(candidate.id, subject) };
  });
  const { stop, lifted } = settle(
    matched
      .filter((m) => m.code !== null)
      .map((m) => ({ ...m.candidate, mode: m.mode, targetClass: null, code: m.code, via: 'mcp', subject: m.subject })),
    options.allowOnce === true
  );
  let fired = 0;
  for (const { candidate, mode, code } of matched) {
    if (record) recordFire({
      at: new Date().toISOString(),
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      candidate: candidate.id,
      mode,
      ...(overrides.has(candidate.id) ? { localMode: overrides.get(candidate.id) } : {}),
      program: firedProgram(candidate, toolName),
      via: 'mcp',
      targetClass: null,
      operandCount: 0,
      originUrl: typeof originUrl === 'string' ? originUrl : '',
      ...exceptionFields(lifted, code),
    });
    fired += 1;
  }
  return { fired, blocking: stop };
}
