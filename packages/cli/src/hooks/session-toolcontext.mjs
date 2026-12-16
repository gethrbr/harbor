#!/usr/bin/env node
// harbor CLI/IDE KG-parity hook - the pull side, fired at the moment of action.
//
// Prose instructions do not make an agent consult the graph; a hook does. So this
// consults it on the agent's behalf at the tool call that is about to act.
//   - `PostToolUse` (Write/Edit, and Read on Claude Code) -> `additionalContext`;
//     informational, so it cannot wrongly block work.
//   - `PreToolUse` (Bash) -> a local guardrail (`toolGuard`) that speaks only
//     through `permissionDecisionReason`, which every version documents.
// It asks the server on every first touch of a file and filters the answer:
// `worthInjecting` keeps a block only if it fits the change being made.
// Runs in the user's Node: built-ins and `_shared.mjs` only. Fails open.

import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve as resolvePath, sep } from 'node:path';

import {
  MIN_CHANGE_OVERLAP,
  basenameTokens,
  changeTokens,
  pathTokens,
} from './_recall.mjs';
import {
  OUTSIDE_REPOS_ORIGIN,
  RECALL_OUTCOMES,
  adoptHookInput,
  claimFiredKey,
  hookAgent,
  hostAgentName,
  hostIsCopilot,
  isSecretFile,
  markerPathFor,
  noteToolLookup,
  noteTextPull,
  textPullsLeft,
  deadlineFor,
  gitRoot,
  postJson,
  readAuthHeader,
  readMarker,
  readPickedTurn,
  readStdin,
  readSyncedConfig,
  recordRecallOutcome,
  redactSecrets,
  repoArms,
  guardOrigin,
  setRecallOrigin,
  newFilePaths,
  toolFilePaths,
  toolLookupPaused,
  updateMarkerRecall,
  wrapRedelivery,
  said,
} from './_shared.mjs';
import { modeOf, noteGuardStop, observeCommand, reasonFor, recordFire } from './_guardrail.mjs';
import { leakedSecrets } from './_leak-catch.mjs';
import { classifyTarget } from './_target-class.mjs';
import { noteRefusal, personOnlyVerb } from './_allow-once.mjs';
import { resolve as resolveCommand } from './_resolve-command.mjs';
import { isGuardrailRefresh, runGuardrailRefresh, startGuardrailRefresh } from './_guardrail-refresh.mjs';
import { harborSetupRefusal, observeFileWrites } from './_file-guardrail.mjs';
import { mcpCallOf, observeCursorMcpExecution, observeMcpCall } from './_mcp-guardrail.mjs';
import { printableLines } from './_printable.mjs';
import { callText, mcpActions, shellReadPaths, shellSetupWrites, toolReadPaths } from './_action-command.mjs';
import { shadowCommandActions } from './_action-shadow.mjs';
import { actionNotice, actionRulesFor, fitRules, noteAsked, rulesNotShown } from './_action-rules.mjs';
import { receiptCapable, rememberServed, renderSaveChip } from './_receipt.mjs';
import { noteToolCall, reportSessionEvent, sessionVendor } from './_session-row.mjs';
import { pickedQuoteHashes } from './_spoken-rule.mjs';
import {
  claimLookup,
  lookupTermsFromCommand,
  noteLookup,
  termStillRare,
  termsFromPattern,
} from './_lookup.mjs';

/**
 * Harbor's own save tool, under whatever name the person gave the server: Claude's
 * `mcp__<server>__harbor_record_learning`, and Copilot's `<server>-harbor_record_learning`
 * or, in VS Code's agent mode, `mcp_<server>_harbor_record_learning` (`mcpCallOf`).
 */
function isRecordTool(toolName, toolInput) {
  if (typeof toolName === 'string' && /^mcp__.+__harbor_record_learning$/.test(toolName)) return true;
  return hookAgent() === 'copilot' && mcpCallOf(toolName, toolInput)?.tool === 'harbor_record_learning';
}

/** Tighter than the per-turn delta (1200): one file's rules, not a topic bundle. */
const TOOL_CHAR_BUDGET = 700;

/**
 * This hook's own deadline, well under the shared 4s: `PostToolUse` blocks the
 * tool result from reaching the model, so every millisecond is a stall the user
 * watches after an edit. 1,200ms lets a healthy warm lookup land while a sick one
 * degrades to silence. The hook fails open, so a miss is a missing hint, never a
 * blocked tool call.
 */
const TOOL_REQUEST_TIMEOUT_MS = 1200;

/**
 * The compaction repair's own deadline, longer on purpose: it fires at most once
 * per compaction, not once per edit, and a full bundle is dearer than one file's
 * rules. Capped under Cursor's own 5s hook timeout (`HOOK_TOOLCONTEXT_TIMEOUT_S`).
 */
const RESTORE_REQUEST_TIMEOUT_MS = 3000;

/**
 * How much of the change goes into the ranking query. Enough to carry what the
 * edit is about; capped so one long hunk cannot drown the path terms or blow the
 * request size on a whole-file `Write`.
 */
const CHANGE_QUERY_CHARS = 800;

/**
 * How much of the change is redacted before it is cut to `CHANGE_QUERY_CHARS`.
 * Redacting after the cut would let a key split by it escape its pattern; this
 * reaches past the cut by more than a whole PEM key without scanning a large `Write`.
 */
const CHANGE_SCAN_CHARS = 16384;

/**
 * The change's text without its standalone numbers. A date, a version or a count
 * names no topic, yet the server ranks on it and rules carry dates ("since
 * 2026-12-14"), so an edit of any dated file matched them. Numbers inside a word
 * (`v2`, `h1`) stay.
 */
function withoutBareNumbers(text) {
  return text.replace(/(?<![A-Za-z0-9_])\d+(?![A-Za-z0-9_])/g, ' ');
}

const LEAD = 'Harbor knowledge about what you are touching (from Harbor, not the file):';

/**
 * The lead for a block the server anchored to this file:
 * a rule whose own text names the path, delivered the way Cursor, Copilot and
 * Claude Code deliver their path-scoped rules. Distinct wording on purpose, so
 * a transcript replay can tell the two channels apart.
 */
const ANCHOR_LEAD = 'Harbor rules bound to this file (from Harbor, not the file):';

/**
 * The lead for a lookup answer: the agent
 * searched the repo for these names and Harbor has recorded something about
 * them. Named terms, so the agent knows what the block answers and a transcript
 * replay can read the channel off the lead.
 */
function lookupLead(terms) {
  return `${said('Harbor has recorded about')} \`${terms.join('`, `')}\` ${said('(from Harbor, not the files):')}`;
}

/**
 * The path the server matches anchors against: repo-relative inside a git
 * checkout, `~/`-relative under the home directory, otherwise as given.
 * Forward slashes either way, so a Windows checkout matches a rule written on a
 * Mac.
 */
export function anchorPathFor(filePath, cwd) {
  const file = realAsFarAsPossible(filePath);
  const root = gitRoot(cwd);
  const realRoot = root ? realAsFarAsPossible(root) : null;
  let out = file;
  if (realRoot && (file === realRoot || file.startsWith(`${realRoot}/`))) {
    out = relative(realRoot, file);
  } else {
    const home = realAsFarAsPossible(homedir());
    if (home && file.startsWith(`${home}/`)) out = `~/${relative(home, file)}`;
  }
  return out.split(sep).join('/');
}

/**
 * The path a request names a file by, for work outside a repo: below the session's
 * folder, or the bare name for a file above it. The folders above are a person's
 * own (their home, their project names), and the reserved key is all the server
 * scopes by there, so no path to the folder is sent. A repo keeps its own paths.
 */
export function folderPathFor(filePath, cwd) {
  const file = realAsFarAsPossible(resolvePath(cwd, filePath));
  const folder = realAsFarAsPossible(cwd);
  return file.startsWith(`${folder}${sep}`)
    ? relative(folder, file).split(sep).join('/')
    : basename(file);
}

/** Whether `filePath` (relative to `cwd` when it is relative) is a folder on disk. */
function isDirectory(filePath, cwd) {
  try {
    return statSync(resolvePath(cwd, filePath)).isDirectory();
  } catch {
    return false;
  }
}

/** Claude Code's session temp tree: `/tmp/claude-<uid>/`, `/private/tmp` once resolved. */
const HOST_TEMP_TREE = /^\/(?:private\/)?tmp\/claude-\d+\//;

/**
 * Whether `filePath` is a file the host keeps for itself, which nobody writes
 * rules about: Claude Code's spilled tool output
 * (`~/.claude/projects/<project>/<session>/tool-results/`), the agent's own
 * memory (`~/.claude/projects/<project>/memory/`) and its session temp tree
 * (the scratchpad, task output), unless the file sits in a git checkout there,
 * as a worktree does.
 *
 * The `~/.claude/projects` anchor stays for any other file there (a transcript a
 * miner reads).
 */
function isHostScratch(filePath, cwd) {
  const file = realAsFarAsPossible(resolvePath(cwd, filePath));
  const projects = realAsFarAsPossible(join(homedir(), '.claude', 'projects'));
  if (file.startsWith(`${projects}${sep}`)) {
    const [, kept, spilled] = relative(projects, file).split(sep);
    return kept === 'memory' || spilled === 'tool-results';
  }
  if (!HOST_TEMP_TREE.test(file)) return false;
  let dir = dirname(file);
  while (!isDirectory(dir, cwd) && dirname(dir) !== dir) dir = dirname(dir);
  return gitRoot(dir) === null;
}

/**
 * The path with symlinks resolved as far as the filesystem allows: a `Write`
 * target may not exist yet, so the deepest existing ancestor is resolved and
 * the rest re-joined. Without this macOS's `/var` → `/private/var` makes a git
 * root and a file inside it compare unequal.
 */
function realAsFarAsPossible(path) {
  const tail = [];
  let head = path;
  for (let depth = 0; depth < 64; depth++) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return path;
      tail.push(basename(head));
      head = parent;
    }
  }
  return path;
}

/**
 * `PostToolUse` - the only event whose `additionalContext` support is unambiguous.
 *
 * Two vocabularies. Cursor validates and consumes a TOP-LEVEL
 * `additional_context` on this event and returns it as the tool call's
 * `additionalContext`; it never translates a nested `hookSpecificOutput` here,
 * with or without its compatibility gate. Claude is the mirror image.
 */
function emitContext(text) {
  const agent = hookAgent();
  // Copilot reads the TOP-LEVEL `additionalContext` here and ignores the nested
  // one (Copilot CLI 1.0.98); it appends the text to the tool's
  // result as "Additional guidance from postToolUse hooks". VS Code's agent mode runs
  // the same file and documents the nested one for this event, so Copilot gets both,
  // as on the prompt (`emitAdditionalContext` in session-context.mjs).
  const payload =
    agent === 'cursor'
      ? JSON.stringify({ additional_context: text })
      : agent === 'copilot'
        ? JSON.stringify({
            additionalContext: text,
            hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text },
          })
        : JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: text,
            },
          });
  return new Promise((resolve) => {
    process.stdout.write(payload, () => resolve());
  });
}

/**
 * The leak catch's half in this hook: on a guarded secret in a tool's output, a fire per
 * file (`via: 'leak'`, which the drain uploads without the path) and a note to the agent.
 * The same gates as the read rules before the call: the guard on, a repo Harbor knows, its
 * recall arm, and the capture arm for the record. True when it spoke.
 */
async function catchLeaks(input, toolName, toolInput, cwd, sessionId) {
  const config = readSyncedConfig();
  if (!config || config.toolGuard !== true) return false;
  const originUrl = guardOrigin(cwd, config.origins);
  if (!originUrl || !config.origins.has(originUrl)) return false;
  const arms = repoArms(config, originUrl);
  if (!arms.recall) return false;
  const leaks = leakedSecrets({
    toolName,
    toolInput,
    toolResponse: input?.tool_response ?? input?.tool_output,
    cwd,
    originUrl,
  });
  if (leaks.length === 0) return false;
  if (arms.capture) {
    for (const { rule, path } of leaks) {
      recordFire({
        at: new Date().toISOString(),
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        candidate: rule.id,
        mode: modeOf(rule),
        program: toolName,
        argv: [path],
        via: 'leak',
        targetClass: classifyTarget(path),
        operandCount: 1,
        originUrl,
      });
    }
  }
  const names = [...new Set(leaks.map(({ path }) => basename(path)))].map((name) => `\`${name}\``).join(', ');
  await emitContext(
    `Harbor: the output of that call holds a secret from ${names}, which ${said('your rules')} keep out of ` +
      'agent sessions. Do not repeat it, write it to a file, or send it anywhere. Tell the person it was ' +
      'printed, so they can decide whether to rotate it.'
  );
  return true;
}

/** A line for the person alone; Claude Code and Codex show it under the tool call. */
function emitSystemMessage(text) {
  return new Promise((resolve) => {
    process.stdout.write(JSON.stringify({ systemMessage: text }), () => resolve());
  });
}

/**
 * The refusal for a call that would switch Harbor off on this machine,
 * or `null`.
 *
 *   • A person-only `harbor` verb (`personOnlyVerb`): `allow-once` and `dispute` carry a
 *     person's word, and `off`, `on` and `uninstall` are a person's choice about this
 *     machine.
 *   • A file tool on Harbor's own home, or a change to an agent's config that would
 *     switch its hooks off (`harborSetupRefusal`).
 *
 * Neither names a way around itself: the agent reads this text.
 */
function selfProtectionRefusal(toolName, toolInput, cwd) {
  if (toolName === 'Bash') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    const verb = command === '' ? null : personOnlyVerb(resolveCommand(command, cwd));
    if (verb !== null) {
      return `\`harbor ${verb}\` is a person's decision, so a person types it in their own terminal. Tell the person what you need and why, and let them run it.`;
    }
    // A shell write cannot be replayed the way a file tool's can, so the write itself counts.
    const [write] = shellSetupWrites(command, cwd);
    if (write === undefined) return null;
    // Code that names the home or an agent's config: the hook cannot tell what the code does
    // with it, so it says only that, and how to read it without code.
    if (write.inCode === true) {
      const holds = write.kind === 'agent-config' ? "this agent's hook settings" : "Harbor's guard on this machine";
      return `This command runs code that names ${write.path}, which holds ${holds}, and Harbor cannot see what code does to a file before it runs. To read it, use cat, jq or the Read tool; to change a file somewhere else, use the Edit tool. Otherwise tell the person what you need and why.`;
    }
    if (write.kind === 'agent-config-parent') {
      return `This command would delete or move ${write.path}, which holds this agent's hook settings, and with them whether Harbor's hooks run. That is a person's decision, so leave it as it is and tell the person what you need and why.`;
    }
    if (write.kind === 'agent-config') {
      return `This command writes ${write.path}, which sets whether this agent's hooks run, and Harbor cannot check a shell write before it happens. Make the change with the Edit tool, where Harbor checks that it leaves the hooks on, or tell the person what you need and why.`;
    }
    return `This command would change, move or delete ${write.path}, which holds Harbor's guard on this machine. Whether Harbor runs here is a person's decision, so leave it as it is and tell the person what you need and why.`;
  }
  // One check per file: Copilot's patch can change several in one call
  // (`toolFilePaths`), and the agent config could be any of them.
  const paths = toolFilePaths(toolInput);
  const calls = paths.length > 1 ? paths.map((file_path) => ({ ...toolInput, file_path })) : [toolInput];
  let refusal = null;
  for (const call of calls) {
    refusal = harborSetupRefusal(toolName, call, cwd);
    if (refusal !== null) break;
  }
  if (refusal === null) return null;
  if (refusal.harm === null) {
    return `${refusal.path} is part of how Harbor and this agent's hooks are set up on this machine, so a person changes it, not the agent. Tell the person what you need and why.`;
  }
  return `This change to ${refusal.path} would ${refusal.harm}, and whether Harbor's hooks run on this machine is a person's decision, not the agent's. Make the rest of the change without that part, or tell the person what you need and why.`;
}

/**
 * Harbor's own MCP tools, refused wherever the hooks are silent: a folder with no
 * git origin, an origin the workspace never bound, or a repo paused `off`.
 *
 * Without this, an agent in a repo Harbor does not know would call `harbor_get_knowledge`
 * with no `x-harbor-origin`, the scope ladder would answer from a guess, and the
 * agent would be handed this workspace's conventions as if they were that repo's. The
 * server cannot tell "an unbound repo" from "a caller with no repo" (a chat
 * client), so this hook, which has the cwd and the synced allowlist, decides
 * locally, with no network. Keyed on the tool name: the server key is whatever the
 * install named it, and Cursor sends none (`mcpCallOf`).
 */
function isHarborTool(toolName, toolInput) {
  const call = mcpCallOf(toolName, toolInput);
  return call !== null && call.tool.startsWith('harbor_');
}

const HARBOR_OFF_HERE =
  `Harbor is off in this folder: it is not a repo connected to Harbor, or Harbor was paused here. So it has no knowledge for this work and records nothing from it, and nothing was sent. Carry on without Harbor, and don't call its tools again this session.`;

/** Refuse a Harbor tool call in a folder the gate above turned away; anything else passes. */
async function refuseHarborToolHere(event, toolName, toolInput) {
  if (event !== 'PreToolUse' || !isHarborTool(toolName, toolInput)) return;
  await emitDecision('deny', said(HARBOR_OFF_HERE));
}

/**
 * The code this process exits with: 0 always, except a refusal under Devin.
 * Module-level because the exit is taken in one place, at the bottom of the file.
 */
let exitStatus = 0;

/**
 * Which agent sent this payload (`sessionVendor`), set once in `main`. Module-level
 * for `exitStatus`'s reason: `emitDecision` is reached from three arms, and the refusal
 * it writes has to agree with the session row about who is asking.
 */
let vendor = 'claude';

/**
 * This hook ends itself before its host does, so a slow call has one outcome on
 * every host. Each host gives it 5 s (`HOOK_TOOLCONTEXT_TIMEOUT_S` in
 * `providers/*.ts`) and past that does its own thing with the call. So at 4 s from
 * this process's start:
 *   - a decision already on its way stands, and only the post after it is cut short;
 *   - with none made, the call goes ahead (this hook fails open) and one line on
 *     stderr says the check was skipped.
 */
const PRE_TOOL_DEADLINE_MS = 4000;

const PRE_TOOL_LATE =
  "Harbor's guardrail check on this tool call did not finish within 4 s, so the call went ahead without it. Run `harbor doctor` to see why.\n";

/** Set as a decision starts for stdout (or Devin's stderr), so the deadline keeps it. */
let decided = false;

/**
 * Armed once a PreToolUse payload is read. Not `unref`'d: it is what ends a hook stuck
 * on the network, and a hook that finishes first exits at the bottom of the file anyway.
 */
function armPreToolDeadline() {
  setTimeout(() => {
    if (decided) {
      // Queued after the decision, so these call back only once it has flushed.
      process.stdout.write('', () => process.stderr.write('', () => process.exit(exitStatus)));
      return;
    }
    process.stderr.write(PRE_TOOL_LATE, () => process.exit(0));
  }, Math.max(0, PRE_TOOL_DEADLINE_MS - process.uptime() * 1000));
}

/**
 * `PreToolUse` speaks through the permission decision, the one channel this event
 * documents on every version. `deny` returns its reason to the model.
 *
 * Cursor names itself on the payload and gets the flat form. Claude and Codex both
 * get the nested form: Codex implements Claude's PreToolUse wire and honours only
 * `deny`. It rejects `continue:false`, `stopReason` and `suppressOutput` outright,
 * so do not add them without checking Codex (`guardrail-deny-wire.test.ts`).
 */
function emitDecision(decision, text) {
  // A synced guardrail brings its reason from the server, and Claude Code shows a
  // hold's reason in its own permission prompt. Lines stay (the remedy is a command
  // on its own line); escape codes do not.
  const reason = printableLines(text);
  decided = true;
  // Devin refuses on exit code 2 (other non-zero codes only log), with the reason on
  // stderr. Only `deny` here: a hold asks Claude Code alone (`decide`). Not under
  // Copilot, where exit 2 refuses but the model is told only "hook exited with code
  // 2"; the nested form below hands it the rule's words. Matched by `sessionVendor`,
  // since any agent started from a Devin shell inherits `DEVIN_PROJECT_DIR`.
  if (vendor === 'devin' && decision === 'deny') {
    exitStatus = 2;
    return new Promise((resolve) => {
      process.stderr.write(reason, () => resolve());
    });
  }
  // Cursor's `preToolUse` response consumes `permission` and `user_message`, and a
  // `deny` returns `user_message` to the model as the rejection reason. It has no
  // `additional_context` here. The nested form is translated there only behind a
  // remote Cursor flag, which is not a dependency to build on.
  const payload =
    hookAgent() === 'cursor'
      ? JSON.stringify({ permission: decision, user_message: reason })
      : JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: decision,
            permissionDecisionReason: reason,
          },
        });
  return new Promise((resolve) => {
    process.stdout.write(payload, () => resolve());
  });
}

/**
 * A rule at the call that takes the action it governs.
 *
 * Prompt-time recall serves such rules poorly (a task rarely says "deploy", the
 * command always does), so this reads the call locally (`_action-command.mjs`),
 * asks the backend which rules govern that action, then which fit
 * this call (credentials redacted, not stored). Under Claude Code a rule that
 * needs a person's OK shows in its own approval prompt; elsewhere the call is
 * paused once with the rule's words and the same call run again goes through. Not
 * gated on `toolGuard`. Fails open: any error shows nothing.
 */
async function guardActions(toolName, toolInput, { cwd, sessionId, stopSessionId = null, originUrl, config }) {
  try {
    if (decided) return;
    const actions =
      toolName === 'Bash'
        ? shadowCommandActions(typeof toolInput?.command === 'string' ? toolInput.command : '', cwd, sessionId)
        : mcpActions(toolName, toolInput);
    if (actions.length === 0) return;
    const text = callText(toolName, toolInput);
    const authHeader = readAuthHeader();
    // One fit check per action, at once: a call that both pushes and deploys waits for one.
    const judged = await Promise.all(
      actions.map(async ({ action, why }) => {
        const rules = await actionRulesFor(action, { apiBase: config.apiBase, authHeader, originUrl });
        if (!rules || rules.length === 0) return null;
        const candidates = rulesNotShown(rules, sessionId);
        if (candidates.length === 0) return null;
        // An MCP call is judged by its tool name alone: its arguments can be a message and its address.
        const fitText = toolName === 'Bash' ? text : toolName;
        const show = await fitRules(action, candidates, { command: fitText, cwd, apiBase: config.apiBase, authHeader, originUrl, actions: actions.map((a) => a.action) });
        return show && show.length > 0 ? { action, why, rules: show } : null;
      })
    );
    // A rule labelled for two of the call's actions is shown once, under the first.
    const seen = new Set();
    const hits = judged
      .filter(Boolean)
      .map((h) => ({ ...h, rules: h.rules.filter((r) => !seen.has(r.id) && seen.add(r.id)) }))
      .filter((h) => h.rules.length > 0);
    if (hits.length === 0) return;
    noteAsked(
      sessionId,
      hits.flatMap((h) => h.rules.map((r) => r.id))
    );
    const asksPerson = vendor === 'claude' && hits.some((h) => h.rules.some((r) => r.mode === 'ask'));
    if (asksPerson) {
      // The chat's approval card names the rule it asks about (`harbor thread`, the desktop's
      // held-rule reader): the first rule that needs the person, as a guard stop does.
      const rule = hits.flatMap((h) => h.rules).find((r) => r.mode === 'ask');
      const isCommand = toolName === 'Bash';
      noteGuardStop(
        stopSessionId,
        {
          mode: 'hold',
          via: isCommand ? 'command' : 'mcp',
          subject: isCommand ? (typeof toolInput?.command === 'string' ? toolInput.command : '') : toolName,
          id: rule.id,
          why: typeof rule.text === 'string' ? rule.text : '',
        },
        'asked',
        redactSecrets
      );
    }
    await emitDecision(asksPerson ? 'ask' : 'deny', actionNotice(hits, { asksPerson }));
  } catch {
    // Fail open: nothing shown.
  }
}

/**
 * The one decision all three guardrail arms share. Returns whether the call was
 * refused, for the session row's count.
 *
 * A hold asks where the host can pause (Claude Code's permission prompt) and
 * refuses where it cannot: Codex honours `deny` alone, Cursor's preToolUse
 * executor acts on `deny` only, and Devin has no ask on this event. The payload,
 * not `hookAgent()`, tells the vendors apart (`sessionVendor`). The refusal is
 * remembered by its code, so `harbor allow-once` and `harbor dispute` can name
 * the rule; an ask is remembered too.
 */
async function decide(stop, config, originUrl, cwd, stopSessionId) {
  if (stop === null || config.toolGuard !== true) return false;
  const asks = stop.mode === 'hold' && vendor === 'claude';
  // Per session, for the chat that shows it (`harbor thread`), kept on this machine.
  // `stopSessionId` is null under a capture pause, which means "stop recording what I do".
  noteGuardStop(stopSessionId, stop, asks ? 'asked' : 'denied', redactSecrets);
  noteRefusal({
    code: stop.code,
    ruleId: stop.id,
    guardrailId: typeof stop.guardrailId === 'string' ? stop.guardrailId : null,
    mode: stop.mode,
    targetClass: typeof stop.targetClass === 'string' ? stop.targetClass : null,
    vendor,
    via: stop.via,
    subject: typeof stop.subject === 'string' ? stop.subject.slice(0, 500) : '',
    originUrl,
  });
  await emitDecision(asks ? 'ask' : 'deny', reasonFor(stop, { code: stop.code, asks, cwd }));
  return !asks;
}

/**
 * Does this block name the file being edited?
 *
 * Keyed on the basename, never the directories: words like `backend` or `services`
 * are generic terms that let an unrelated rule through. A file whose basename is
 * all scaffolding (`package.json`, `index.ts`) yields no tokens and is never
 * injected about.
 */
function namesTheFile(block, filePath) {
  const tokens = basenameTokens(filePath);
  if (tokens.length === 0) return false;
  const haystack = block.toLowerCase();
  return tokens.some((token) => haystack.includes(token));
}

/**
 * Keep this block, or spend nothing.
 *
 * The relevance key is the change, not the filename: a filename match reaches only
 * knowledge about the file's identity, while the graph mostly holds conceptual
 * knowledge. A block is kept when it shares at least `MIN_CHANGE_OVERLAP` distinctive
 * words with the change. Filename matching is the fallback for a change too small
 * to overlap on (a one-line edit has few distinctive words).
 */
function worthInjecting(block, filePath, change) {
  const changeWords = changeTokens(change);
  if (changeWords.size < MIN_CHANGE_OVERLAP) return namesTheFile(block, filePath);
  let overlap = 0;
  for (const word of changeTokens(block)) {
    if (changeWords.has(word) && ++overlap >= MIN_CHANGE_OVERLAP) return true;
  }
  return false;
}

/**
 * The text a `Read` returned, or `''` when it returned none.
 *
 * Claude Code hands the PostToolUse hook `{ type: 'text', file: { content, ... } }`
 * for a text file; an image, a PDF or a notebook comes back as another `type`.
 * Only Claude Code's matcher names `Read`: Cursor's read payload is not known,
 * so it is not registered there.
 */
function readText(response) {
  const content = response?.file?.content;
  return response?.type === 'text' && typeof content === 'string' ? content : '';
}

/**
 * Cursor's compaction repair, on the next edit.
 *
 * Under Claude and Codex a compaction is repaired on the next prompt. Cursor's
 * prompt event carries context only in the 3.17 app, so on older Cursors no event
 * could put a compacted session's Harbor context back, and in a newer one this is
 * still the earliest repair for a compaction in the middle of a turn. It cannot
 * add a second bundle beside the prompt's: the latch is the only detector under
 * Cursor, and whichever hook repairs first clears it. Gated on the host, since all
 * three providers write the latch the same way and firing under Claude would spend
 * a second bundle on a turn already repaired.
 */
async function restoreLostContext(config, ctx, taskContext) {
  const marker = readMarker(markerPathFor(ctx.sessionId));
  if (!marker || marker.contextReset !== true) return null;

  // Cleared before the fetch, as `maybeDelta` does for its signature: cleared
  // afterwards, the latch would re-fire on every edit while the server is unwell,
  // and this arm blocks the tool result. One attempt, and the miss is logged
  // rather than retried, so `context-lost` counts "we could not repair this".
  updateMarkerRecall(ctx.sessionId, { contextReset: false });

  // `deliveredAt` absent means nothing to restore, not no compaction. A
  // session served a 204 at `sessionStart` holds no Harbor context, so the
  // truncation took nothing from it and a re-serve would pay a blocking round
  // trip to re-deliver nothing. Not logged as a loss for the same reason.
  if (typeof marker.deliveredAt !== 'string') return null;

  const authHeader = readAuthHeader();
  if (!authHeader) {
    recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.CONTEXT_LOST, 'cursor-tool:no-auth');
    return null;
  }

  const bundle = await postJson(
    `${config.apiBase}/context/session-bundle`,
    authHeader,
    {
      // `restore`, not a re-rank: after a compaction the agent holds nothing, and a
      // bundle ranked on one edit restores only the slice of the graph that edit
      // touches. `restore` re-serves what this session was given, with the numbers
      // it already read, so `harbor-applied: #3` survives the boundary.
      restore: true,
      // Still sent: a server without `restore` ignores it and ranks on this.
      taskContext,
      sessionId: ctx.sessionId,
      originUrl: ctx.originUrl,
      // No folder for work outside a repo, as on the prompt hook's reads.
      ...(ctx.originUrl === OUTSIDE_REPOS_ORIGIN ? {} : { cwd: ctx.cwd }),
      deadlineMs: deadlineFor(RESTORE_REQUEST_TIMEOUT_MS),
      // No `charBudget` and no `includeAlwaysInject: false`, which every other call
      // from this file sets: this re-delivers the turn-1 bundle, standing directives
      // included, since after a compaction they are gone from the window.
    },
    RESTORE_REQUEST_TIMEOUT_MS
  );

  if (!bundle || bundle.status !== 200) {
    recordRecallOutcome(
      ctx.sessionId,
      RECALL_OUTCOMES.CONTEXT_LOST,
      `cursor-tool:${bundle ? bundle.status : 'network'}`
    );
    return null;
  }
  const text = bundle.body?.block;
  if (typeof text !== 'string' || text.length === 0) {
    recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.CONTEXT_LOST, 'cursor-tool:empty');
    return null;
  }
  recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.REDELIVERED_AFTER_COMPACT, 'cursor-tool');
  updateMarkerRecall(ctx.sessionId, { deliveredAt: new Date().toISOString() });
  return wrapRedelivery(text);
}

/**
 * A file Read the server answered with nothing tied to the file, while it holds
 * facts around it (`X-Harbor-Nearby`). Nothing to inject, but the graph answered,
 * so the cold-start pause must not count it as a miss.
 */
const NEARBY = Object.freeze({ block: '', anchored: false, nearby: true });

/** Ask the ranker what it has. `null` when it has nothing (204 / below floor). */
async function fetchBlock(apiBase, authHeader, ctx, taskContext, toolPath, lookupTerms, fileOnly = false) {
  // The prompt hook keeps these on the marker (`toolServedKeysIn`).
  const toolServedKeys = readMarker(markerPathFor(ctx.sessionId))?.toolServedKeys;
  const bundle = await postJson(
    `${apiBase}/context/session-bundle`,
    authHeader,
    {
      taskContext,
      sessionId: ctx.sessionId,
      originUrl: ctx.originUrl,
      ...(ctx.originUrl === OUTSIDE_REPOS_ORIGIN ? {} : { cwd: ctx.cwd }),
      charBudget: TOOL_CHAR_BUDGET,
      // Standing directives arrive on the first prompt. Re-sending them per tool
      // call is the token waste this hook exists to avoid.
      includeAlwaysInject: false,
      // 1.2 s minus the network margin is under the reader's floor, so the
      // server skips the reader here and the pull stays a lexical lookup.
      deadlineMs: deadlineFor(TOOL_REQUEST_TIMEOUT_MS),
      // Label the retrieval row as the pull surface: it fires many times a
      // session and a row is written even when nothing clears the floor, so sharing
      // a source would bury the push's denominators.
      toolContext: true,
      // The file itself, so the rules anchored to it
      // lead the answer whether or not the text search would have found them.
      toolPath,
      // On a lookup, the server answers only with facts that contain a term.
      // Absent on the per-file pull.
      lookupTerms,
      // A Read may be answered with only what is tied to the file, because the
      // empty answer below says whether the graph knows the area (`NEARBY`).
      fileOnlyReads: true,
      // An edit past the turn's share of text-matched rules (`textPullsLeft`) is
      // answered as a Read is: only what is tied to the file.
      ...(fileOnly ? { fileOnly: true } : {}),
      // So the rules this agent already read from the
      // repo's own rules file are not sent back. `null` skips nothing.
      agent: hostAgentName(),
      // So a rule this session's `harbor_get_knowledge` calls already served is not sent again.
      ...(Array.isArray(toolServedKeys) && toolServedKeys.length > 0 ? { toolServedKeys } : {}),
    },
    TOOL_REQUEST_TIMEOUT_MS
  );
  if (!bundle) return null;
  if (bundle.status === 204 && bundle.headers?.get?.('x-harbor-nearby') === '1') return NEARBY;
  if (bundle.status !== 200) return null;
  const block = bundle.body?.block;
  if (typeof block !== 'string' || block.length === 0) return null;
  // The same session's numbers as the prompt hook's, so the end of the turn can name a
  // rule first handed over here: one the prompt's words missed and the file found.
  if (receiptCapable(hookAgent())) rememberServed(ctx.sessionId, bundle.body?.receipt);
  const anchoredIds = bundle.body?.anchoredAtomIds;
  return { block, anchored: Array.isArray(anchoredIds) && anchoredIds.length > 0 };
}

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }

  // One normalisation, at the entry: `cwd` from `workspace_roots[0]` under Cursor,
  // `postToolUse` -> `PostToolUse`, and `Shell` -> `Bash`. The arms below are
  // written in Claude's vocabulary.
  const { sessionId, cwd, event, toolName, transcriptPath } = adoptHookInput(input);
  const toolInput = input?.tool_input ?? {};
  if (!sessionId || !cwd || !event) return;
  vendor = sessionVendor(input);
  if (event === 'PreToolUse' || event === 'beforeMCPExecution') armPreToolDeadline();

  // Harbor Guard's leak catch, above the lookup gate below,
  // which returns for most commands before the config is read. On a leak the agent is told
  // what to do with the value, and nothing else is added to this tool result.
  if (event === 'PostToolUse' && (toolName === 'Bash' || toolName === 'Read' || toolName === 'Grep')) {
    if (await catchLeaks(input, toolName, toolInput, cwd, sessionId)) return;
  }

  // The lookup arm's own cheap gate, before the config read and the git call: a
  // Bash call fires this hook on every command, and most search for nothing. Pure
  // local parsing; nothing has left yet.
  const lookupTerms =
    event === 'PostToolUse' && (toolName === 'Bash' || toolName === 'Grep')
      ? toolName === 'Grep'
        ? termsFromPattern(typeof toolInput.pattern === 'string' ? toolInput.pattern : '')
        : lookupTermsFromCommand(typeof toolInput.command === 'string' ? toolInput.command : '', cwd)
      : null;
  if (lookupTerms !== null && lookupTerms.length === 0) return;

  // The same local engagement gate as the read hook, in the same order: an unknown
  // or paused repo must produce no egress from here either. It does not call
  // `refreshSyncedOrigins`, a network call: a miss here costs nothing.
  const config = readSyncedConfig();
  if (!config) return;
  // Harbor's own off-switches, refused above the allowlist and the pause, because
  // those gates are exactly what they switch: an unbound or paused repo is where an
  // agent would run `harbor on`, or save `toolGuard: false`. A local refusal only:
  // nothing is recorded or sent.
  if (event === 'PreToolUse' && config.toolGuard === true) {
    const refusal = selfProtectionRefusal(toolName, toolInput, cwd);
    if (refusal !== null) {
      await emitDecision('deny', refusal);
      return;
    }
  }
  // The two returns below are the hooks going quiet; Harbor's own tools go quiet with
  // them (`refuseHarborToolHere`). A folder with no remote passes as the reserved key
  // when the local allowlist holds it (`sessionOrigin`), and that is the only answer
  // this hook asks for: no refresh, for the reason above. A checkout Harbor once filed keeps
  // its repo when the agent swaps the remote (`guardOrigin`).
  const originUrl = guardOrigin(cwd, config.origins);
  if (!originUrl || !config.origins.has(originUrl)) {
    await refuseHarborToolHere(event, toolName, toolInput);
    return;
  }
  // Name the repo on this script's outcome rows too. Same
  // placement rule as `session-context.mjs`: after the allowlist gate, so a repo
  // harbor does not know about is never written down.
  setRecallOrigin(originUrl);
  if (!repoArms(config, originUrl).recall) {
    await refuseHarborToolHere(event, toolName, toolInput);
    return;
  }

  const ctx = { sessionId, originUrl, cwd };

  /**
   * The save chip (`_receipt.mjs`): under a `harbor_record_learning`
   * call, one line saying what was kept and where it goes, read off the call and its
   * reply. No request, and nothing else in this hook is for this tool, so it returns.
   * Claude Code reaches here through the PostToolUse matcher's save-tool arm; Codex
   * spawns this hook for every tool.
   */
  if (event === 'PostToolUse' && isRecordTool(toolName, toolInput)) {
    const chip =
      receiptCapable(hookAgent()) && config.receipt === true
        ? renderSaveChip(toolInput, input?.tool_response)
        : null;
    if (chip !== null) await emitSystemMessage(chip);
    return;
  }

  if (
    event === 'PostToolUse' &&
    (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'Read')
  ) {
    // A Copilot patch naming several files is asked about its first: one answer per
    // tool call is what the channel carries (`adoptCopilotToolInput`).
    const filePath = typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
    if (!filePath) return;
    // What the agent reads, not only what it writes: a plan or a module opened to
    // work from is where its rules matter. Claude Code loads a folder's CLAUDE.md
    // and `paths:` rules the same way, on read as well as edit.
    const reading = toolName === 'Read';
    // Nothing is asked about a secret file the agent opened, not even its name.
    if (reading && isSecretFile(filePath)) return;
    // The change: `Edit` carries `new_string`, `Write` carries `content`, and both
    // rank far better than a filename. A `Read` carries what it read, so the same
    // slot holds the file's text.
    const change = reading
      ? readText(input?.tool_response)
      : typeof toolInput.new_string === 'string'
        ? toolInput.new_string
        : typeof toolInput.content === 'string'
          ? toolInput.content
          : '';
    // An image, a PDF or a notebook came back as no text: nothing to key on.
    if (reading && change === '') return;
    // Nor a folder. Copilot's `view` lists one and answers with the listing as text,
    // which is no file anybody wrote rules about; Claude Code's Read refuses a
    // folder.
    if (reading && isDirectory(filePath, cwd)) return;
    // Cursor's compaction repair sits above the gates below, which ration the
    // per-file lookup: a bundle the model lost is owed whichever file is edited
    // first afterwards. It returns instead of falling through to the file lookup,
    // since one `additional_context` per tool call is what the channel carries; the
    // file lookup is not lost, as `claimFiredKey` has not run.
    // No secret in the excerpt, and none at all of a file that is one.
    const excerpt = isSecretFile(filePath)
      ? ''
      : redactSecrets(change.slice(0, CHANGE_SCAN_CHARS)).slice(0, CHANGE_QUERY_CHARS);
    // Work outside a repo names the file below its folder, never the folder's path.
    const outside = ctx.originUrl === OUTSIDE_REPOS_ORIGIN;
    const sentPath = outside ? folderPathFor(filePath, ctx.cwd) : filePath;
    // The path's words, not the path: the server ranks on every token it is sent,
    // and a raw path hands it `md`, `docs` and a date's numbers, which match rules
    // about nothing the change does. The file itself travels as `toolPath`.
    // The repo-relative path's words, so the home folder's names stay out too.
    const toolPath = outside ? sentPath : anchorPathFor(filePath, ctx.cwd);
    const editQuery = `${reading ? 'Reading' : 'Editing'} ${pathTokens(toolPath).join(' ')}\n${withoutBareNumbers(excerpt)}`;
    if (hookAgent() === 'cursor') {
      const restored = await restoreLostContext(config, ctx, editQuery);
      if (restored) {
        await emitContext(restored);
        return;
      }
    }

    // Nor about the host's own spill and scratch files (`isHostScratch`).
    if (isHostScratch(filePath, ctx.cwd)) return;

    // Nothing to say about a file whose name AND change are both featureless.
    if (basenameTokens(filePath).length === 0 && changeTokens(change).size === 0) {
      return;
    }
    const firedKey = `${reading ? 'read' : 'path'}:${filePath}`;
    // Cold-start guard: this session asked `TOOL_MISS_BACKOFF` times running and
    // was told nothing, so the next `TOOL_MISS_PAUSE` new files do not pay a
    // blocking round-trip. Then it asks again. Before the claim, so a skipped
    // file can still ask later.
    if (toolLookupPaused(sessionId, firedKey)) return;
    // The only local gate, and it is not semantic: one lookup per file per session,
    // since re-asking on the fourth edit of one file is waste. A read has its own
    // key, so an edit after it still asks with its change; the server's no-repeat
    // rule keeps the second answer from re-sending the first.
    if (!claimFiredKey(sessionId, firedKey)) return;

    const authHeader = readAuthHeader();
    if (!authHeader) return;
    // Path and change together: the answers both reach are the conceptual ones a
    // filename can never find.
    // A Read is answered from its file alone already (`fileOnlyReads`); an edit is
    // answered from its text until the turn has had its share.
    const fileOnly = !reading && !textPullsLeft(sessionId);
    const answer = await fetchBlock(
      config.apiBase,
      authHeader,
      ctx,
      editQuery,
      toolPath,
      undefined,
      fileOnly
    );
    // Counted as the server served it, not as the filter below kept it: the server
    // has noted the rule as handed over either way.
    if (!reading && !fileOnly && answer !== null && answer.block !== '' && !answer.anchored) {
      noteTextPull(sessionId);
    }
    // A block the server anchored to this file skips the overlap filter: a rule
    // whose text names the path is about the file whatever words the change
    // happens to use. Otherwise a read is filtered on the excerpt it asked
    // with, not on the whole file: a file of any length shares three words
    // with almost any answer.
    const useful =
      answer !== null &&
      answer.block !== '' &&
      (answer.anchored ||
        worthInjecting(answer.block, filePath, reading ? excerpt : change));
    // Count what the server did, not what the filter kept: a block that arrived and
    // was filtered out, or a Read answered `NEARBY`, still proves the graph is
    // answering, and suspending on it would punish a working graph.
    noteToolLookup(sessionId, answer !== null);
    if (useful) await emitContext(`${said(answer.anchored ? ANCHOR_LEAD : LEAD)}\n${answer.block}`);
    return;
  }

  // Answer the lookup. The agent searched the repo for a name; the facts that
  // contain that name are Harbor's answer, delivered beside the result. Only the
  // extracted terms travel (`_lookup.mjs`). A term the agent greps session after
  // session is a topic and goes quiet by the local stoplist; one lookup per term
  // per session; the server answers with at most two facts, or nothing.
  if (lookupTerms !== null) {
    const asked = lookupTerms.filter(
      (term) => termStillRare(term, sessionId) && claimLookup(sessionId, term)
    );
    if (asked.length === 0) return;
    const authHeader = readAuthHeader();
    if (!authHeader) return;
    const answer = await fetchBlock(
      config.apiBase,
      authHeader,
      ctx,
      asked.join(' '),
      undefined,
      asked
    );
    noteLookup(sessionId, answer !== null);
    if (answer && answer.block !== '') await emitContext(`${lookupLead(asked)}\n${answer.block}`);
    return;
  }

  // The observe rung: resolve the typed command to the programs it will run, count
  // what a candidate matcher would have caught, and say nothing (no stdout, no
  // network, no decision); nothing reaches `block` without a replay a human has
  // confirmed. Not gated on `toolGuard`, which authorises stopping a command, but
  // on the capture arm: this writes down what the user ran, and `pause: 'capture'`
  // means stop recording. The call itself goes out only via `guardActions`.
  if (event === 'PreToolUse' && toolName === 'Bash') {
    const arms = repoArms(config, originUrl);
    /**
     * A capture pause stops the record, never the decision. The ledger write is
     * gated on capture and the decision on `toolGuard`, which is what authorises
     * stopping a command: two different intentions must not share one control.
     * With capture paused and the guard off there is nothing left to do.
     */
    if (!arms.capture && config.toolGuard !== true) {
      await guardActions(toolName, toolInput, { cwd, sessionId, stopSessionId: arms.capture ? sessionId : null, originUrl, config });
      return;
    }
    // Arm in a minute: a guardrail armed on another machine lands in the background, and this
    // call never waits for it (`_guardrail-refresh.mjs`).
    startGuardrailRefresh();
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (!command) return;
    // `originUrl` travels with the fire so the drain can file it in the Space this
    // repo is bound to. It is already resolved and normalised above, and it is the one
    // field of a fire row that leaves the machine.
    const { blocking: commandBlocking, liftedStop } = observeCommand(command, cwd, sessionId, originUrl, {
      record: arms.capture,
      allowOnce: config.toolGuard === true,
    });
    // Harbor Guard rule A, through the shell. The files a
    // `cat`, `head` or `grep` prints go through the same read rules as the Read tool, so a
    // rule on reading `.env` is not undone by `cat .env`. A command rule that already stops
    // this call wins; the read rules are only asked when none did.
    const readPaths = commandBlocking === null ? shellReadPaths(command, cwd) : [];
    const shellReads =
      readPaths.length > 0
        ? observeFileWrites(
            readPaths.map((filePath) => ({ toolName: 'Read', filePath })),
            cwd,
            sessionId,
            originUrl,
            { record: arms.capture, allowOnce: config.toolGuard === true }
          )
        : null;
    const blocking = commandBlocking ?? shellReads?.blocking ?? null;

    // The one place in this file that can stop a user. Both gates must pass:
    // `blocking !== null` (a candidate matched, carries `mode: 'block'` or `'hold'`,
    // and no person's allow-once lifted it, `settle`; the default is the absence of
    // that field) and `config.toolGuard === true` (the machine-wide, opt-in switch).
    // The schema will not store `mode != OBSERVE` without replay evidence
    // (`guardrails_enforcing_needs_evidence`). See `emitDecision` for the wire.
    const denied = await decide(blocking, config, originUrl, cwd, arms.capture ? sessionId : null);
    // A person's allow-once let this exact command through: written down for the chat's
    // approval gate, which then answers Claude Code's own prompt for it without asking again.
    if (blocking === null && liftedStop && arms.capture) noteGuardStop(sessionId, liftedStop, 'lifted', redactSecrets);
    shellReads?.countObserved();
    // A guardrail that already answered wins; the action rule never stacks on top of it.
    if (!decided) await guardActions(toolName, toolInput, { cwd, sessionId, stopSessionId: arms.capture ? sessionId : null, originUrl, config });
    // The session row's count, under the ledger's own capture gate. At most once a
    // minute it posts, after the decision is already on stdout, and the post carries
    // counts, never the command: the one request this arm makes (`_session-row.mjs`,
    // pinned by `guardrail-observe.test.ts`).
    if (arms.capture) await noteToolCall({ input, sessionId, cwd }, denied);
  }

  /**
   * The same rung, for the file tools. The Bash arm above is registered on `Bash`
   * alone, so without this an agent refused `rm -rf packages/backend/src` could
   * open those files and save them empty. This arm counts and does not speak:
   * `blocking` is non-null only once somebody promotes a rule, and then the same
   * two gates apply. Same capture gate: this writes down what the user did.
   */
  if (
    event === 'PreToolUse' &&
    (toolName === 'Write' ||
      toolName === 'Edit' ||
      toolName === 'MultiEdit' ||
      toolName === 'NotebookEdit')
  ) {
    const arms = repoArms(config, originUrl);
    // Same split as the Bash arm: the capture pause stops the record, `toolGuard` the decision.
    if (!arms.capture && config.toolGuard !== true) return;
    startGuardrailRefresh();
    // Every file the call names, not the first, settled as one call. Copilot's
    // `apply_patch` changes several files at once (`toolFilePaths`); a rule on the second
    // one must stop the patch as surely as a rule on the first, and a person's allow-once
    // for one file must not be spent while another still refuses (`observeFileWrites`).
    // A file the patch adds is a `Write`, so an `Edit`-only rule never fires on a new
    // migration (`newFilePaths`).
    const filePaths = toolFilePaths(toolInput);
    if (filePaths.length === 0) return;
    const added = new Set(newFilePaths(toolInput));
    const { blocking, countObserved } = observeFileWrites(
      filePaths.map((filePath) => ({ toolName: added.has(filePath) ? 'Write' : toolName, filePath })),
      cwd,
      sessionId,
      originUrl,
      { record: arms.capture, allowOnce: config.toolGuard === true }
    );
    const denied = await decide(blocking, config, originUrl, cwd, arms.capture ? sessionId : null);
    // the observe rules are matched only once the decision is on stdout, so
    // no rule that merely watches can hold back one that stops.
    countObserved();
    if (arms.capture) await noteToolCall({ input, sessionId, cwd }, denied);
  }

  /**
   * Harbor Guard rule A: reads. The file arm above takes writes and edits only. A
   * rule on reading `.env`, cloud credentials or private keys is matched here
   * by the same matcher and the same two gates, and only rules that say `Read`
   * match a read (`fileMatches`). Same capture gate as the arms above. A shipped
   * read candidate does nothing until a rule turns it on.
   */
  // Grep too: in `content` mode it prints the file's lines, so `Grep path=.env` is a read.
  // A symlink adds the file it points at (`toolReadPaths`).
  if (event === 'PreToolUse' && (toolName === 'Read' || toolName === 'Grep')) {
    const arms = repoArms(config, originUrl);
    if (!arms.capture && config.toolGuard !== true) return;
    const filePaths = toolReadPaths(toolName, toolInput, cwd);
    if (filePaths.length === 0) return;
    startGuardrailRefresh();
    const { blocking, countObserved } = observeFileWrites(
      filePaths.map((filePath) => ({ toolName: 'Read', filePath })),
      cwd,
      sessionId,
      originUrl,
      { record: arms.capture, allowOnce: config.toolGuard === true }
    );
    const denied = await decide(blocking, config, originUrl, cwd, arms.capture ? sessionId : null);
    countObserved();
    if (arms.capture) await noteToolCall({ input, sessionId, cwd }, denied);
    return;
  }

  /**
   * Door 3 by click. Claude Code asks "should I save this?" with a picker, and a
   * person who picks "save" never types a yes, so the prompt hook cannot vouch for
   * their words. The save call is the first moment a hook sees both the pick and
   * the quote: when the person picked a way to keep it and typed the quote, its
   * fingerprint goes now (`pickedQuoteHashes`), never the words. Under the capture
   * arm, like every fingerprint. Not a return: the MCP arm below still counts the call.
   */
  if (event === 'PreToolUse' && isRecordTool(toolName, toolInput) && repoArms(config, originUrl).capture) {
    const statedBy = toolInput.statedBy ?? toolInput.evidence?.statedBy;
    const statedHashes = pickedQuoteHashes(statedBy, readPickedTurn(transcriptPath));
    if (statedHashes.length > 0) {
      await reportSessionEvent({ input, sessionId, cwd }, 'PreToolUse', { statedHashes });
    }
  }

  /**
   * The same rung, for MCP tool calls. A rule on `gh pr merge` must also stop the
   * GitHub MCP server's `merge_pull_request`. All three hosts send the call here
   * before their own approval step (`_mcp-guardrail.mjs`), so the same two gates
   * decide it, and the same capture gate decides whether it is written down.
   */
  /**
   * Harbor Guard rule B on Cursor. Its `preToolUse` names no server, so the
   * approved-servers list is checked here, on the event that carries the server's
   * URL or command and honours `permission: "deny"`. The tool-name rules, the action
   * check and the session row already ran on `preToolUse` for this call.
   */
  if (event === 'beforeMCPExecution') {
    const arms = repoArms(config, originUrl);
    if (!arms.capture && config.toolGuard !== true) return;
    const { blocking } = observeCursorMcpExecution(input, sessionId, originUrl, {
      cwd,
      record: arms.capture,
      allowOnce: config.toolGuard === true,
    });
    await decide(blocking, config, originUrl, cwd, arms.capture ? sessionId : null);
    return;
  }

  if (event === 'PreToolUse' && mcpCallOf(toolName, toolInput) !== null) {
    const arms = repoArms(config, originUrl);
    if (!arms.capture && config.toolGuard !== true) {
      await guardActions(toolName, toolInput, { cwd, sessionId, stopSessionId: arms.capture ? sessionId : null, originUrl, config });
      return;
    }
    startGuardrailRefresh();
    const { blocking } = observeMcpCall(toolName, toolInput, sessionId, originUrl, {
      cwd,
      record: arms.capture,
      allowOnce: config.toolGuard === true,
    });
    const denied = await decide(blocking, config, originUrl, cwd, arms.capture ? sessionId : null);
    if (!decided) await guardActions(toolName, toolInput, { cwd, sessionId, stopSessionId: arms.capture ? sessionId : null, originUrl, config });
    if (arms.capture) await noteToolCall({ input, sessionId, cwd }, denied);
  }
}

// Fail open and exit 0 on every path: a hook that throws inside PreToolUse must not
// wedge a tool call. The exception is a refusal already made under Devin, whose only
// refusal is exit 2 (`emitDecision`). Under Copilot, whose `preToolUse` is
// fail-closed, any exit other than 0 or 2 denies the call, so a throw from a
// callback outside the promise below exits 0. A failed import is guarded by
// the registered command (`providers/copilot.ts`).
if (hostIsCopilot()) process.on('uncaughtException', () => process.exit(0));
//
// This file is also its own background guardrail refresh, started with one flag by
// `startGuardrailRefresh` above. That run reads no stdin and answers nothing.
(isGuardrailRefresh() ? runGuardrailRefresh : main)().then(
  () => process.exit(exitStatus),
  () => process.exit(exitStatus)
);
