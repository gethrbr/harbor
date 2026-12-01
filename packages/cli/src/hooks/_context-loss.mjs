// Context loss: whether a session's context was truncated since the last prompt,
// so recall can send what was served again.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { GET_KNOWLEDGE_TOOL_SUFFIX, KG_FENCE, MAX_MCP_SERVED_KEYS, SERVED_LINE, normalizeEntry, toolResultText } from './_citations.mjs';
import { parseTranscriptLine } from './_transcript.mjs';

// ── Context loss ─────────────────────────────
// Recall is keyed to a session but needs to be keyed to a context window, and the two differ
// after the first truncation. `session-context.mjs` delivers the full bundle on turn 1, writes
// a marker, and then speaks only on a topic shift, while compaction silently deletes turn 1's
// injection from the model's context. The marker knows nothing about it, so the agent would
// work on with no Harbor context. Auto-compaction at the context ceiling needs no user action.

/**
 * Substring probes for a context-truncation boundary in a host transcript.
 *
 * Claude Code's spelling, with two probes rather than one: `isCompactSummary` rides the
 * summary-carrying user record and `compactMetadata` rides its sibling, so matching either
 * survives one being renamed. Whitespace-tolerant because the JSON is the host's to format.
 * Other hosts get their boundary from a hook event instead; a transcript we cannot parse must
 * read as no information, never as no truncation.
 */
const TRUNCATION_PROBE = /"isCompactSummary"\s*:\s*true|"compactMetadata"\s*:/;

/**
 * The one-off look-back for a session with no recorded scan offset (one already in flight, or
 * whose marker predates the field). 4 MB reaches back past the compaction boundaries seen in
 * long transcripts, and is spent at most once per session: from the second prompt on, the scan
 * reads only the bytes appended since the last one.
 */
const TRUNCATION_BACKFILL_BYTES = 4 * 1024 * 1024;

/**
 * Has this session's context been truncated since we last looked? Reads only the
 * bytes appended since the previous prompt. `compactedAt` tells a boundary
 * appended late (a prompt typed during `/compact`) from a new compaction.
 *
 * @param {string} transcriptPath
 * @param {number} [scanOffset] bytes already examined on a previous prompt.
 * @returns {{truncated: boolean, offset: number, compactedAt?: string | null}} `offset` is what to
 *   persist (unchanged if unreadable); `compactedAt` is the newest compaction `timestamp`, or
 *   `null` if unreadable; `servedKeys` are keys of `harbor_get_knowledge` answers in the bytes.
 */
export function scanForContextTruncation(transcriptPath, scanOffset) {
  const known =
    typeof scanOffset === 'number' && Number.isFinite(scanOffset) && scanOffset >= 0
      ? scanOffset
      : null;
  const unchanged = { truncated: false, offset: known ?? 0, servedKeys: [] };
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return unchanged;

  let size;
  try {
    size = statSync(transcriptPath).size;
  } catch {
    return unchanged; // no information - see the @returns note.
  }

    // A file that shrank was rotated or swapped under us: the offset describes bytes that no
    // longer exist, so fall back to the one-off look-back.
  const resumable = known !== null && known <= size;
  const floor = Math.max(0, size - TRUNCATION_BACKFILL_BYTES);
  // The floor also caps a resumable read: >4 MB appended since the last
  // prompt means one turn wrote more than most transcripts here hold in total,
  // and bounding the work matters on a path that runs inside an 8 s cap.
  const start = resumable ? Math.max(known, floor) : floor;
  const length = size - start;
  if (length <= 0) return { truncated: false, offset: size, servedKeys: [] };

  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(length);
    const read = readSync(fd, buf, 0, length, start);
    // A partial leading line is fine: this is a substring probe, not a parser,
    // so a boundary straddling the seam is still found on one side of it.
    const text = buf.toString('utf8', 0, read);
    const servedKeys = toolServedKeysIn(text);
    if (!TRUNCATION_PROBE.test(text)) return { truncated: false, offset: size, servedKeys };
    return {
      truncated: true,
      offset: size,
      compactedAt: newestCompactionAt(text),
      servedKeys,
    };
  } catch {
    return unchanged;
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
 * The newest `timestamp` among the compaction records in `text`, or `null` when
 * one of them is not a whole JSON line with a readable time (a record cut by the
 * scan's seam). `null` means *assume it is new*: a repair too many is a repeated
 * block, a repair too few is a session with no Harbor context.
 */
function newestCompactionAt(text) {
  let newest = null;
  for (const line of text.split('\n')) {
    if (!TRUNCATION_PROBE.test(line)) continue;
    let at;
    try {
      at = Date.parse(JSON.parse(line).timestamp);
    } catch {
      return null;
    }
    if (!Number.isFinite(at)) return null;
    if (newest === null || at > newest) newest = at;
  }
  return newest === null ? null : new Date(newest).toISOString();
}

/**
 * The served keys of this session's own `harbor_get_knowledge` answers in `text`, a stretch of
 * raw transcript, oldest first. The MCP transport files what a call served under its
 * `Mcp-Session-Id`, not this session's id, and prints it as `harbor-served: <key>`, so a later
 * recall can name these keys and the server leaves out what they served.
 *
 * Paired by `tool_use_id`, as the citation scrape pairs them, so a `Read` of a file that prints
 * the line is not taken for a served block. A record cut by the scan's seam is skipped; a call
 * and its answer land in one turn, so both sit on the same side of it.
 */
function toolServedKeysIn(text) {
  const knowledgeToolUseIds = new Set();
  const keys = [];
  for (const line of text.split('\n')) {
    if (!line.includes(GET_KNOWLEDGE_TOOL_SUFFIX) && !line.includes(KG_FENCE)) continue;
    let entry;
    try {
      entry = parseTranscriptLine(line);
    } catch {
      continue;
    }
    const normalized = normalizeEntry(entry);
    if (!normalized) continue;
    for (const block of normalized.blocks) {
      if (
        block?.type === 'tool_use' &&
        typeof block.name === 'string' &&
        block.name.endsWith(GET_KNOWLEDGE_TOOL_SUFFIX)
      ) {
        knowledgeToolUseIds.add(block.id);
      } else if (block?.type === 'tool_result' && knowledgeToolUseIds.has(block.tool_use_id)) {
        const served = SERVED_LINE.exec(toolResultText(block.content));
        if (served && !keys.includes(served[1])) keys.push(served[1]);
      }
    }
  }
  return keys;
}

/**
 * `known` with `found` added, newest last, the oldest dropped past the eight
 * the server reads. Anything that is not a string is dropped.
 */
export function mergeToolServedKeys(known, found) {
  const keys = (Array.isArray(known) ? known : []).filter((key) => typeof key === 'string');
  for (const key of Array.isArray(found) ? found : []) {
    if (typeof key !== 'string') continue;
    const at = keys.indexOf(key);
    if (at !== -1) keys.splice(at, 1);
    keys.push(key);
  }
  return keys.slice(-MAX_MCP_SERVED_KEYS);
}
