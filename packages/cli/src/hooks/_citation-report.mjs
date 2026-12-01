// The citation report: what a session was served and what it cited, sent from the end of every
// turn, and closed at the session's end.
//
// Why every turn, not only SessionEnd: Claude Code cancels a SessionEnd hook that runs past
// about 1.5 s, which a transcript scrape plus a request may not fit. When `Stop` fires, the
// turn's final message (the one that carries `harbor-applied:`) is already in the transcript,
// and the scrape also reads it from `last_assistant_message`. So each turn sends the full
// report, and SessionEnd only has to notice that the last one already landed.
//
// Repeating a report does not re-count it: each one carries everything cited so far, and the
// server merges them into the session's one `HOOK_SCRAPE` row (`MERGED_SURFACES`).

import { createHash } from 'node:crypto';

import {
  adoptHookInput,
  markerPathFor,
  postJson,
  readAuthHeader,
  readMarker,
  readSyncedConfig,
  scrapeSessionTranscript,
  SENTINEL_NAMES,
  updateMarkerReportKey,
} from './_shared.mjs';
import { pendingSubagentServes, settleSubagentServes } from './_subagent.mjs';

/**
 * The report's body for a transcript that could be read, shared by the end of a turn, the
 * session's end and the next session's drain, so the three cannot drift apart.
 *
 * `scraperSentinels` says which sentinels this scraper can read: an empty `citedOrdinals`
 * from a client that cannot see the one the server asked for is a blind spot, not a zero,
 * and the server declines to count it. `learningRefs`, `mcpServed`, `noiseOrdinals` and
 * `wrongFlags` are lists of things to file, so they are sent only when non-empty. An empty
 * `citedOrdinals` is a real zero and is always sent.
 */
export function citationReportBody(sessionId, scrape) {
  return {
    sessionId,
    citedOrdinals: scrape.ordinals,
    scraperSentinels: SENTINEL_NAMES,
    ...(scrape.learningRefs.length > 0 ? { learningRefs: scrape.learningRefs } : {}),
    ...(scrape.mcpServed.length > 0 ? { mcpServed: scrape.mcpServed } : {}),
    ...(scrape.noiseOrdinals?.length > 0 ? { noiseOrdinals: scrape.noiseOrdinals } : {}),
    ...(scrape.wrongFlags?.length > 0 ? { wrongFlags: scrape.wrongFlags } : {}),
  };
}

/**
 * The report body plus the subagent serves still queued for this session (`_subagent.mjs`),
 * each as `{ agentId, ordinals, chars? }`: the ordinals the server issued, read off the block a
 * subagent was handed, so the server can write one `SUBAGENT` served row per subagent.
 *
 * Outside the report key, on purpose. The serves are sent once and then dropped from the
 * queue, so keying on them would make the next report differ from the last one that landed and
 * cost SessionEnd a request it is meant not to need. A queued serve is instead a reason to send
 * on its own: see the `unchanged` test in `reportCitationsAtTurnEnd`.
 */
export function withSubagentServes(body, serves) {
  return Array.isArray(serves) && serves.length > 0 ? { ...body, subagentServed: serves } : body;
}

/**
 * What a report said, as a short fingerprint the marker can keep.
 *
 * `deliveredAt` is in it because a serve changes nothing in the body: a turn that was served
 * new rules and cited none scrapes the same as the turn before it. The server still has to hear
 * about it, since its drain is what turns those rules into served counts, and the marker's
 * `deliveredAt` moves on every block that reached the model.
 */
export function citationReportKey(body, deliveredAt) {
  return createHash('sha256')
    .update(JSON.stringify(body))
    .update('\n')
    .update(typeof deliveredAt === 'string' ? deliveredAt : '')
    .digest('hex')
    .slice(0, 32);
}

/**
 * The end-of-turn report. Returns what happened, for the tests; the hook prints nothing.
 *
 * It never marks the session reported. The session is still running, and a turn that is
 * interrupted, or a crash, can still add a citation after this report. The next session's drain
 * closes a session left open, and it is the only path that will see that last change. A
 * SessionEnd whose scrape matches the key recorded here closes it without a request.
 */
export async function reportCitationsAtTurnEnd(input) {
  if (input === null || typeof input !== 'object') return 'no-input';
  const { sessionId, transcriptPath, lastAssistantMessage } = adoptHookInput(input);
  if (!sessionId) return 'no-session';
  // Marker-gated like every report: no marker means this session never read a bundle, so it
  // never touched the backend and has nothing to report (the engagement gate: no egress).
  const marker = readMarker(markerPathFor(sessionId));
  if (!marker) return 'not-engaged';
  const config = readSyncedConfig();
  const authHeader = readAuthHeader();
  if (!config || !authHeader) return 'no-credential';
  // An unreadable transcript is no information, and no information is left to the session's
  // end and the drain rather than sent as a zero. The payload's final message goes in
  // too: Claude Code and Codex send it, so a host that writes its transcript after `Stop`
  // still has this turn's citation counted now.
  const scrape = scrapeSessionTranscript(
    transcriptPath || marker.transcriptPath,
    lastAssistantMessage
  );
  if (scrape === null) return 'unreadable';
  const body = citationReportBody(sessionId, scrape);
  const key = citationReportKey(body, marker.deliveredAt);
  const subagents = pendingSubagentServes(sessionId);
  // Most turns cite nothing new and are served nothing new: no request.
  if (marker.reportKey === key && subagents.length === 0) return 'unchanged';
  const res = await postJson(
    `${config.apiBase}/context/session-report`,
    authHeader,
    withSubagentServes(body, subagents)
  );
  // Only a landed report is remembered, so a failed one is sent again at the next turn's end.
  if (res?.status !== 200) return 'kept';
  updateMarkerReportKey(sessionId, key);
  settleSubagentServes(sessionId, subagents);
  return 'reported';
}
