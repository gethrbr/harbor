// The rules about an action, for the moment an agent takes it.
//
// `_action-command.mjs` says which guarded actions a call takes (deploy, push, delete ...).
// This module asks the backend which rules govern each action
// (`GET /context/action-rules?action=deploy`), asks which fit this call (`fitRules`), and
// words what the reader sees.
// Cached for a day per action, workspace credential and repo, because the fetch sits in front
// of a tool call with a 4 s deadline. An empty answer is cached too. A rule is shown once per
// session. `fitRules` sends the call (credentials redacted, cut to 2,000 characters) to
// `POST /context/action-fit`; it is the one request that carries the command.
//
// Fails open everywhere: any error means nothing is shown, never a stopped command.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { HARBOR_DIR, getJsonRaw, postJson, readJsonFile, redactSecrets, said, writeAtomicSync } from './_shared.mjs';

export const ACTION_RULES_PATH = join(HARBOR_DIR, 'action-rules.json');
export const ACTION_ASKED_PATH = join(HARBOR_DIR, 'action-asked.json');

/** How long a fetched answer is used before it is asked for again. */
export const ACTION_RULES_FRESH_MS = 24 * 60 * 60 * 1000;
/** The fetch sits inside the PreToolUse hook's 4 s deadline, so it gets less than that. */
export const ACTION_RULES_TIMEOUT_MS = 2500;
/** The fit check's deadline: the server gives its model 2.5 s, this waits a little longer. */
export const ACTION_FIT_TIMEOUT_MS = 3000;
/** The command is cut to this before it is sent (the server's `ACTION_FIT_COMMAND_CHARS`). */
const FIT_COMMAND_CHARS = 2000;
/** Sessions remembered; older ones are dropped when the file is written. */
const ASKED_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
/** A rule longer than this is cut; the person reads it in one glance. */
const RULE_CHARS = 400;
/** Rules kept per action from the server's answer (`MAX_ACTION_GUARD_RULES`). */
const MAX_RULES = 40;
/** Rules shown in one notice. */
const SHOWN = 3;
const MODES = new Set(['ask', 'never', 'step']);

const cacheKey = (authHeader, originUrl) => `${String(authHeader).slice(-16)}|${originUrl || '-'}`;

/** One rule from the server, made safe: an older server sends `{id, text}` only (a spend ask). */
function cleanRule(r) {
  if (!r || typeof r.id !== 'string' || typeof r.text !== 'string' || !r.text.trim()) return null;
  const mode = MODES.has(r.mode) ? r.mode : 'ask';
  const names = Array.isArray(r.names) ? r.names.filter((n) => typeof n === 'string' && n.trim()).slice(0, 6) : [];
  return { id: r.id, text: r.text.trim(), mode, names };
}

/**
 * The rules for `action`: from the day's cache, else from the backend.
 * Returns an array (possibly empty) or null when nothing could be learned.
 */
export async function actionRulesFor(action, { apiBase, authHeader, originUrl, now = Date.now(), getImpl = getJsonRaw }) {
  try {
    if (!apiBase || !authHeader) return null;
    const key = `${action}|${cacheKey(authHeader, originUrl)}`;
    const cache = readJsonFile(ACTION_RULES_PATH) ?? {};
    const hit = cache[key];
    if (hit && Array.isArray(hit.rules) && now - Number(hit.at) < ACTION_RULES_FRESH_MS && now >= Number(hit.at)) {
      return hit.rules.map(cleanRule).filter(Boolean);
    }
    const query = new URLSearchParams({ action });
    if (originUrl) query.set('originUrl', originUrl);
    const fetched = await getImpl(`${apiBase.replace(/\/+$/, '')}/context/action-rules?${query}`, authHeader, ACTION_RULES_TIMEOUT_MS);
    if (fetched?.status !== 200 || !Array.isArray(fetched.body?.data)) return null;
    const rules = fetched.body.data.map(cleanRule).filter(Boolean).slice(0, MAX_RULES);
    try {
      mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
      writeAtomicSync(ACTION_RULES_PATH, `${JSON.stringify({ ...cache, [key]: { at: now, rules } })}\n`);
    } catch {
      // An unwritten cache costs one more fetch next time, nothing else.
    }
    return rules;
  } catch {
    return null;
  }
}

/** Whether this session was already shown `ruleId` (or, for `spend` before labels, the action). */
export function alreadyAsked(sessionId, ruleId) {
  if (!sessionId) return false;
  const asked = readJsonFile(ACTION_ASKED_PATH) ?? {};
  return typeof asked[`${ruleId}|${sessionId}`] === 'number';
}

/** Write down that this session was shown these rules, and drop sessions older than three days. */
export function noteAsked(sessionId, ruleIds, now = Date.now()) {
  if (!sessionId) return;
  try {
    const asked = readJsonFile(ACTION_ASKED_PATH) ?? {};
    const kept = Object.fromEntries(Object.entries(asked).filter(([, at]) => typeof at === 'number' && now - at < ASKED_KEEP_MS));
    for (const id of [].concat(ruleIds)) kept[`${id}|${sessionId}`] = now;
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    writeAtomicSync(ACTION_ASKED_PATH, `${JSON.stringify(kept)}\n`);
  } catch {
    // Unwritten, the next such call in this session shows it again: louder, never silent.
  }
}

/** The rules not yet shown in this session: the candidates the fit check judges. */
export function rulesNotShown(rules, sessionId) {
  return rules.filter((r) => !alreadyAsked(sessionId, r.id));
}

const SECRET_NAME = '[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD)?|PWD|AUTH|CREDENTIALS?|COOKIE|SESSION)[A-Za-z0-9_]*';
const ARG = `(?:\\$?'(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*"|[^\\s;&|]+)`;
const SECRET_ASSIGN = new RegExp(`\\b(${SECRET_NAME})=${ARG}`, 'gi');
const SECRET_FLAG = new RegExp(`(?<=^|\\s)(--?[\\w-]*(?:value|secret|token|password|passwd|key|auth|credential|body)[\\w-]*)(=|\\s+)${ARG}`, 'gi');
const AUTH_HEADER = /((?:authorization|x-api-key|api-key|cookie|set-cookie|private-token|x-auth-token|[\w-]*(?:token|session|secret)[\w-]*)\s*:\s*(?:(?:bearer|basic|token)\s+)?)[^'"\n]+/gi;
/** `-u user:password` (curl and friends); a bare `-u origin` is git's upstream, not a credential. */
const USER_FLAG = /(?<=^|\s)(-u|--user)(=|\s+)('[^']*:[^']*'|"[^"]*:[^"]*"|[^\s;&|'"]*:[^\s;&|'"]*)/g;
const SHORT_PASS = /(?<=^|\s)-p(?!\s*-)(\S+)/g;
const URL_CREDENTIALS = /(\b[a-z][\w+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const QUOTED = /'[^']*'|"[^"]*"/g;
const HEREDOC = /(<<-?\s*['"]?(\w+)['"]?[^\n]*\n)[\s\S]*?(\n\s*\2\b)/g;

/**
 * The command as the fit check may read it. Beyond the credential catalog (`redactSecrets`), a
 * value that looks like a secret by where it sits is blanked: a `*_TOKEN=` / `*PASSWORD=`
 * assignment, a `--value` / `--secret-string` / `--token` / `--body` flag, `-u` / `--user`, a
 * `-p<value>`, a secret-named header, credentials in a URL. When ANY of the call's `actions` is
 * `secrets`, every quoted string and heredoc body is blanked too, for every action's fit
 * request: what the rule is about is the program and the file, never the value. Pure and
 * exported for tests.
 */
export function fitCommandText(actions, command) {
  let out = redactSecrets(String(command));
  if ([].concat(actions).includes('secrets')) out = out.replace(HEREDOC, '$1[REDACTED]$3').replace(QUOTED, "'[REDACTED]'");
  out = out
    .replace(URL_CREDENTIALS, '$1[REDACTED]@')
    .replace(SECRET_ASSIGN, '$1=[REDACTED]')
    .replace(SECRET_FLAG, '$1$2[REDACTED]')
    .replace(USER_FLAG, '$1$2[REDACTED]')
    .replace(SHORT_PASS, '-p[REDACTED]')
    .replace(AUTH_HEADER, '$1[REDACTED]');
  return out.slice(0, FIT_COMMAND_CHARS);
}

/**
 * Which of `rules` apply to this call, from `POST /context/action-fit`: the rules kept, in their
 * order, or `null` when the server could not say (old server, timeout, error), which shows nothing.
 */
export async function fitRules(action, rules, { command, cwd, apiBase, authHeader, originUrl, actions = [action], postImpl = postJson }) {
  try {
    if (!apiBase || !authHeader || rules.length === 0 || typeof command !== 'string' || !command.trim()) return null;
    const body = {
      action,
      command: fitCommandText(actions, command),
      ruleIds: rules.map((r) => r.id),
      ...(cwd ? { cwd: String(cwd).slice(0, 300) } : {}),
      ...(originUrl ? { originUrl } : {}),
    };
    const res = await postImpl(`${apiBase.replace(/\/+$/, '')}/context/action-fit`, authHeader, body, ACTION_FIT_TIMEOUT_MS);
    if (res?.status !== 200 || !Array.isArray(res.body?.data)) return null;
    const keep = new Set(res.body.data.filter((id) => typeof id === 'string'));
    return rules.filter((r) => keep.has(r.id));
  } catch {
    return null;
  }
}

const cut = (text) => (text.length > RULE_CHARS ? `${text.slice(0, RULE_CHARS - 1).trimEnd()}…` : text);

const ACTION_WORDS = {
  spend: 'spends AI model budget',
  deploy: 'changes a live environment',
  'db-change': 'writes to a database',
  'push-merge': 'pushes or merges',
  'delete-data': 'deletes or discards something',
  'publish-release': 'publishes or releases',
  'send-outside': 'sends something to people outside this session',
  secrets: 'reads or moves a secret',
};

/** What the spend check's reason names as the costly part, in plain words. */
function plainSpendWhy(why) {
  const [kind, detail = ''] = String(why).split(':');
  if (kind === 'agent-run') return `it starts an AI agent run (\`${detail}\`)`;
  if (kind === 'agent-flag') return 'it starts an AI agent run';
  if (kind === 'model') return `it names a pay-per-use model (\`${detail}\`)`;
  if (kind === 'endpoint') return `it calls a pay-per-use AI API (\`${detail}\`)`;
  if (kind === 'file' || kind === 'written-then-run') return `it runs \`${detail}\`, which calls a pay-per-use model`;
  return 'it runs code that calls a pay-per-use model';
}

function whyText(action, why) {
  if (action === 'spend') return plainSpendWhy(why);
  return why ? `\`${why}\`` : 'this call';
}

/**
 * The words the person (Claude Code's approval prompt) or the agent (a one-time pause) reads.
 * `hits` is `[{ action, why, rules }]`; `asksPerson` says whether a person answers this one.
 */
export function actionNotice(hits, { asksPerson }) {
  const lines = [];
  const first = hits[0];
  lines.push(`Harbor: this call ${ACTION_WORDS[first.action] ?? 'takes a guarded action'}: ${whyText(first.action, first.why)}.`);
  const shown = hits.flatMap((h) => h.rules).slice(0, SHOWN);
  for (const rule of shown) lines.push(`${said('Your rule:')} "${cut(rule.text)}"`);
  const needsPerson = shown.some((r) => r.mode === 'ask');
  if (asksPerson) {
    lines.push(needsPerson ? 'Approve only if the person already agreed to this.' : 'Approve only if this call follows the rule.');
  } else if (needsPerson) {
    lines.push('Harbor paused this call once. This rule needs the person\'s OK: ask them first, and run the same command again only after they say yes.');
  } else {
    lines.push('Harbor paused this call once so the rule is read before it runs. If the call follows the rule, run it again unchanged. If it does not, do what the rule says first, or stop and tell the person.');
  }
  return lines.join('\n');
}
