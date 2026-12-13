// Reads a session for the server: secrets redacted, the previous turn, the last
// reply, and the scrape the report sends.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { isHostNotice } from './_capture-hints.mjs';
import { ownWords } from './_carried.mjs';
import { GET_KNOWLEDGE_TOOL_SUFFIX, KG_FENCE, LEARNING_REF, MAX_APPLIED_ORDINALS, MAX_LEARNING_REFS, MAX_MCP_SERVED_KEYS, RECORD_TOOL_SUFFIX, SERVED_LINE, TEXT_BLOCK_TYPES, attributeCitations, citedOrdinalsIn, codexMcpRefText, hookAttachmentText, normalizeEntry, renderedOrdinals, toolResultText, verdictsIn } from './_citations.mjs';
import { forEachLineSync } from './_home.mjs';
import { parseTranscriptLine } from './_transcript.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// No secret leaves in what the hooks send. The prompt, the turn before it and an excerpt of
// every file the agent wrote go to the server as typed, `.env` included. The server redacts
// what it stores; this keeps a key from being sent in the first place.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A copy of `packages/ai/src/lib/secret-patterns.ts`, the catalog every server
 * layer redacts with. A copy because the hooks import nothing outside this
 * folder; `hook-secret-egress.test.ts` fails the day the two differ.
 */
export const SECRET_PATTERNS = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /(?:aws_?)?secret_?access_?key["']?\s*(?:[=:]\s*)?["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi,
  /\bgh[posur]_[A-Za-z0-9_]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g,
  /\bsk-or-v1-[A-Za-z0-9]{32,}/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bxox[bpas]-[A-Za-z0-9-]+\b/g,
  /\bxapp-[0-9]-[A-Za-z0-9-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\bpypi-AgE[A-Za-z0-9_-]{50,}/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{32,}\b/g,
  /\bntn_[A-Za-z0-9]{40,}\b/g,
  /\bsecret_[A-Za-z0-9]{43}\b/g,
  /\bATATT[A-Za-z0-9_=-]{20,}/g,
  /\bpdl_(?:live|sdbx)_apikey_[A-Za-z0-9_]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /(?<=:\/\/[^:\s/?#[\]]*:)(?!\d{1,5}[/?#])(?!\[REDACTED\]@)\S{1,1024}?(?=@[^\s@/?#]{0,253}(?:[/?#:\s]|$))/g,
  /(?<=:\/\/)[0-9a-f]{32}(?=[:@])/g,
  /(?:api[_-]?key|secret|password|token|auth)\s*[=:]\s*['"]?[A-Za-z0-9._~+/=-]{16,}['"]?/gi,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\\[nr]|[A-Za-z0-9+/=\r\n]){16,}/g,
  /\b[sr]k_(live|test)_[A-Za-z0-9]{20,}\b/g,
  /\b[0-9a-f]{32}\b(?=.*(?:twilio|auth_token))/gi,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,
];

/** `text` with every credential the catalog knows replaced by `[REDACTED]`. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, () => '[REDACTED]');
  }
  return out;
}

/** Files whose content IS the secret, matched on the name alone. */
const SECRET_FILE_NAME =
  /^(?:\.env.*|.*\.(?:pem|key)|id_(?:rsa|dsa|ecdsa|ed25519).*|.*credentials.*|\.npmrc|\.netrc)$/i;

/** True for a file no excerpt of is ever sent, only its path. */
export function isSecretFile(filePath) {
  const name = String(filePath).split(/[\\/]/).pop() ?? '';
  return SECRET_FILE_NAME.test(name);
}

/** How far back `readPreviousTurn` and `readPickedTurn` look. A turn is usually a few KB. */
const PREVIOUS_TURN_TAIL_BYTES = 512 * 1024;
const PREVIOUS_MESSAGE_CHARS = 400;
const PREVIOUS_REPLY_CHARS = 700;

/**
 * The turn before `currentPrompt`, as the server's recall reader reads it:
 *   User: <the previous message>
 *   Assistant: <the start of the last reply>
 * or `''` when the transcript holds neither (a new session, an unreadable format or file).
 *
 * A follow-up names nothing on its own ("so how do we fix it"), so the reader needs the turn
 * before it. This reads only the tail, newest record first, and stops at the first real message:
 * tool results, sidechains, meta records, compaction summaries and command echoes are not
 * messages anyone typed. The prompt this hook is answering is skipped.
 */
export function readPreviousTurn(transcriptPath, currentPrompt) {
  const tail = readFileTail(transcriptPath, PREVIOUS_TURN_TAIL_BYTES);
  if (tail === '') return '';

  const squash = (text) => text.replace(/\s+/g, ' ').trim();
  // Codex writes what the user typed as `input_text`.
  const textOf = (blocks) =>
    squash(
      blocks
        .filter(
          (b) =>
            (TEXT_BLOCK_TYPES.has(b?.type) || b?.type === 'input_text') &&
            typeof b.text === 'string'
        )
        .map((b) => b.text)
        .join(' ')
    );
  const render = (said, reply) =>
    [
            // Redacted before the cut, since half a key would not match its pattern.
      said ? `User: ${redactSecrets(said).slice(0, PREVIOUS_MESSAGE_CHARS)}` : '',
      reply ? `Assistant: ${redactSecrets(reply).slice(0, PREVIOUS_REPLY_CHARS)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

  const current = squash(typeof currentPrompt === 'string' ? currentPrompt : '');
  let reply = '';
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '') continue;
    let entry;
    try {
      entry = parseTranscriptLine(lines[i]);
    } catch {
      continue; // the tail's first line is usually cut in half
    }
    if (entry?.isSidechain === true || entry?.isMeta === true) continue;
    if (entry?.isCompactSummary === true) continue;
    const message = normalizeEntry(entry);
    if (!message) continue;
    if (message.role === 'assistant') {
      // Newest first, so the first text found is how the last reply began
      // its final message: the answer, not the narration between tool calls.
      if (!reply) reply = textOf(message.blocks);
      continue;
    }
    if (message.role !== 'user') continue;
    if (message.blocks.some((b) => b?.type === 'tool_result')) continue;
    // The person's own words: a chat Harbor carried in ahead of them (`_carried.mjs`) is no turn of theirs.
    const said = ownWords(textOf(message.blocks));
    // A peer's report opens with plain words, so the tag test alone misses it.
    if (!said || said.startsWith('<') || said.startsWith('[Request interrupted') || isHostNotice(said)) {
      continue;
    }
    if (!reply && said === current) continue; // this prompt, already written
    return render(said, reply);
  }
  return render('', reply);
}

/**
 * A `readPreviousTurn` result without its two speaker labels, for use as a
 * search key. `user` and `assistant` are words people write about, so left in
 * they would match on every thin prompt. The server strips the same two labels
 * (`searchTextForThinPrompt` in `context-session.controller.ts`).
 */
/**
 * The agent's last answer, as text, for the correction
 * the person is typing now. The last assistant entry with any text wins, so an
 * entry that only called tools is skipped for the answer before it. Secrets
 * are redacted like every other transcript read; `maxChars` keeps the tail.
 */
export function readLastReply(transcriptPath, maxChars) {
  const tail = readFileTail(transcriptPath, PREVIOUS_TURN_TAIL_BYTES);
  if (tail === '') return '';
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '') continue;
    let entry;
    try {
      entry = parseTranscriptLine(lines[i]);
    } catch {
      continue;
    }
    if (entry?.isSidechain === true || entry?.isMeta === true) continue;
    if (entry?.isCompactSummary === true) continue;
    const message = normalizeEntry(entry);
    if (!message || message.role !== 'assistant') continue;
    const text = message.blocks
      .filter(
        (b) => (TEXT_BLOCK_TYPES.has(b?.type) || b?.type === 'input_text') && typeof b.text === 'string'
      )
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (text === '') continue;
    return redactSecrets(text).slice(-maxChars);
  }
  return '';
}

export function turnWords(conversation) {
  return String(conversation).replace(/^(?:User|Assistant): /gm, '');
}

/**
 * Door 3 by click: what the person picked this turn, and the messages they typed, newest first.
 *
 * Claude Code asks with a picker (`AskUserQuestion`), and the pick comes back as that tool's
 * result, `toolUseResult.answers`, never as a prompt, so the prompt hook never sees it. Picks
 * are kept only from after the newest typed message. Same tail and skips as `readPreviousTurn`;
 * a host with no picker reads as no answers.
 *
 * @param {string} transcriptPath
 * @returns {{ typed: string[], answers: Array<{ question: string, answer: string }> }}
 */
export function readPickedTurn(transcriptPath) {
  const typed = [];
  const answers = [];
  const lines = readFileTail(transcriptPath, PREVIOUS_TURN_TAIL_BYTES).split('\n');
  for (let i = lines.length - 1; i >= 0 && typed.length < 2; i--) {
    if (lines[i].trim() === '') continue;
    let entry;
    try {
      entry = parseTranscriptLine(lines[i]);
    } catch {
      continue; // the tail's first line is usually cut in half
    }
    if (entry?.isSidechain === true || entry?.isMeta === true) continue;
    if (entry?.isCompactSummary === true) continue;
    const picked = entry?.toolUseResult?.answers;
    if (typed.length === 0 && picked !== null && typeof picked === 'object' && !Array.isArray(picked)) {
      for (const [question, answer] of Object.entries(picked)) {
        if (typeof answer === 'string') answers.push({ question, answer });
      }
    }
    const message = normalizeEntry(entry);
    if (message?.role !== 'user') continue;
    if (message.blocks.some((b) => b?.type === 'tool_result')) continue;
    // Lines kept: a quote is matched inside one line the person typed.
    const said = ownWords(
      message.blocks
        .filter((b) => (TEXT_BLOCK_TYPES.has(b?.type) || b?.type === 'input_text') && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
    ).trim();
    if (!said || said.startsWith('<') || said.startsWith('[Request interrupted') || isHostNotice(said)) continue;
    typed.push(said);
  }
  return { typed, answers };
}

/** The last `bytes` of a file as text, or `''` when it cannot be read. */
function readFileTail(path, bytes) {
  if (typeof path !== 'string' || path === '') return '';
  let fd;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    if (size - start <= 0) return '';
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(size - start);
    const read = readSync(fd, buf, 0, size - start, start);
    return buf.toString('utf8', 0, read);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * One read of a transcript, two return legs: the citation ordinals the model named and the
 * `lrn_` refs the server handed back to `record_learning`, for all three host shapes.
 *
 * `ordinals` is the union of every `harbor-applied:` number the assistant wrote across all turns
 * (the last message lags on disk at SessionEnd). Refs come from a `*record_learning` result paired
 * by `tool_use_id`, since `list_learnings` prints other sessions' refs. `mcpServed` holds numbers
 * owned by a `harbor_get_knowledge` block; `finalMessage` is the optional Stop payload text.
 *
 * Returns `null` when the transcript could not be read or understood, `[]` only when it was
 * understood and held nothing: an unreadable transcript is no information, not a zero.
 */
export function scrapeSessionTranscript(transcriptPath, finalMessage = '') {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return null;

  const recordToolUseIds = new Set();
  /** `tool_use_id` → refs, held until we know which calls were record_learning. */
  const refsByToolUse = new Map();
  const learningRefs = new Set();
  /** Records whose shape we recognised: the comprehension gate's evidence. */
  let understood = 0;
  /** Every served block and every citing message, in transcript order. */
  const events = [];
  let seq = 0;
  const knowledgeToolUseIds = new Set();
  /** `tool_use_id` → served block, held until we know which calls served it. */
  const blocksByToolUse = new Map();

  const addRefs = (text) => {
    for (const match of text.matchAll(LEARNING_REF)) learningRefs.add(match[1]);
  };

  const readable = forEachLineSync(transcriptPath, (line) => {
    if (line.trim() === '') return;
    let entry;
    try {
      // Copilot's records arrive in Claude's shape (`parseTranscriptLine`); one that
      // says nothing this scrape reads is `null` and skipped like a partial line.
      entry = parseTranscriptLine(line);
    } catch {
      return; // a partial / non-JSON line - skip, keep scanning
    }
    if (entry === null) return;
    seq++;

    // The hook's own block, as Claude Code records it. A message record it is
    // not, so it is answered here and never reaches `normalizeEntry`.
    const hookText = hookAttachmentText(entry);
    if (hookText !== null) {
      understood++;
      if (hookText.includes(KG_FENCE)) {
        events.push({ seq, kind: 'hook', ordinals: renderedOrdinals(hookText) });
      }
      return;
    }

    // Codex's MCP calls are self-contained and need no pairing; see the helper.
    const codexRefs = codexMcpRefText(entry);
    if (codexRefs !== null) {
      understood++;
      if (codexRefs !== '') addRefs(codexRefs);
    }

    const normalized = normalizeEntry(entry);
    if (!normalized) return;
    understood++;

    for (const block of normalized.blocks) {
      if (TEXT_BLOCK_TYPES.has(block?.type) && typeof block.text === 'string') {
        if (normalized.role !== 'assistant') continue;
        const cite = citeEvent(seq, block.text);
        if (cite !== null) events.push(cite);
        continue;
      }
      if (
        block?.type === 'tool_use' &&
        typeof block.name === 'string' &&
        typeof block.id === 'string'
      ) {
        if (block.name.endsWith(RECORD_TOOL_SUFFIX)) {
          recordToolUseIds.add(block.id);
        } else if (block.name.endsWith(GET_KNOWLEDGE_TOOL_SUFFIX)) {
          knowledgeToolUseIds.add(block.id);
        }
        continue;
      }
      if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const text = toolResultText(block.content);
        if (text === '') continue;
        if (text.includes(KG_FENCE)) {
          const served = SERVED_LINE.exec(text);
          if (served) {
            blocksByToolUse.set(block.tool_use_id, {
              seq,
              kind: 'mcp',
              key: served[1],
              ordinals: renderedOrdinals(text),
            });
          }
        }
        if (!text.includes('lrn_') && !text.includes('pref_')) continue;
        const refs = refsByToolUse.get(block.tool_use_id) ?? new Set();
        for (const match of text.matchAll(LEARNING_REF)) refs.add(match[1]);
        refsByToolUse.set(block.tool_use_id, refs);
      }
    }
  });
  // Could not be opened at all - no information, exactly as before.
  if (!readable) return null;

    // A file we parsed but did not comprehend is no information, not a zero. Every host writes
    // at least one message record per session, so `understood === 0` on a non-empty transcript
    // means the shape is not one of the three above; returning `[]` there would silently
    // resume the confident zero for a fourth host. It also catches metadata-only stubs
    // (`bridge-session`, `last-prompt`) whose turns live somewhere this reader cannot see.
  if (understood === 0) return null;

  // Resolved after the whole file, not inline: a `tool_result` can be written
  // before its `tool_use` is read back (compaction, sidechains), and an inline
  // check would drop those silently.
  for (const [toolUseId, refs] of refsByToolUse) {
    if (!recordToolUseIds.has(toolUseId)) continue;
    for (const ref of refs) learningRefs.add(ref);
  }
  // Same pairing rule for the served blocks: only a result that came back from
  // a `*harbor_get_knowledge` call is a block this agent was served.
  for (const [toolUseId, block] of blocksByToolUse) {
    if (knowledgeToolUseIds.has(toolUseId)) events.push(block);
  }
  // The turn's final message, when the host handed it to `Stop`, is the last
  // thing in the session whether or not the transcript has it on disk yet. As
  // the last cite it attributes as it would from the file, and a repeat of a
  // cite the file already holds adds nothing (`attributeCitations` keeps sets).
  const finalCite = citeEvent(Number.MAX_SAFE_INTEGER, finalMessage);
  if (finalCite !== null) events.push(finalCite);
  events.sort((a, b) => a.seq - b.seq);
  const { hookOrdinals, byKey } = attributeCitations(events);

  return {
    ordinals: [...hookOrdinals].slice(0, MAX_APPLIED_ORDINALS),
    learningRefs: [...learningRefs].slice(0, MAX_LEARNING_REFS),
    mcpServed: [...byKey].slice(0, MAX_MCP_SERVED_KEYS).map(([sessionKey, set]) => ({
      sessionKey,
      ordinals: [...set].slice(0, MAX_APPLIED_ORDINALS),
    })),
    ...hookVerdicts(events),
  };
}

/** A message's sign-off as a cite event, or null when it names nothing. */
function citeEvent(seq, text) {
  const ordinals = citedOrdinalsIn(text);
  const { noise, wrong } = verdictsIn(text);
  if (ordinals.length === 0 && noise.length === 0 && wrong.length === 0) return null;
  return { seq, kind: 'cite', ordinals, noise, wrong };
}

const MAX_WRONG_FLAGS = 20;

/**
 * The noise numbers and wrong flags that belong to the
 * hook's own blocks. A number a `harbor_get_knowledge` block owns is left
 * out rather than filed under the hook session, where it would name a
 * different fact, so the tool's own verdicts are not read here. One number
 * flagged twice keeps its last reason that says something.
 */
function hookVerdicts(events) {
  const noise = attributeCitations(events, (cite) => cite.noise).hookOrdinals;
  const wrong = attributeCitations(events, (cite) => cite.wrong.map((f) => f.ordinal)).hookOrdinals;
  const reasons = new Map();
  for (const event of events) {
    if (event.kind !== 'cite') continue;
    for (const flag of event.wrong) {
      if (!reasons.has(flag.ordinal) || flag.reason !== '') reasons.set(flag.ordinal, flag.reason);
    }
  }
  return {
    noiseOrdinals: [...noise].slice(0, MAX_APPLIED_ORDINALS),
    wrongFlags: [...wrong]
      .slice(0, MAX_WRONG_FLAGS)
      .map((ordinal) => ({ ordinal, reason: reasons.get(ordinal) ?? '' })),
  };
}
