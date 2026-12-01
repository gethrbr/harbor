#!/usr/bin/env node
// harbor CLI/IDE KG-parity hook - `SessionEnd`, and on Codex `Stop`.
//
// Closes a session's books when it ends: the citation report (`_citation-report.mjs`)
// and the session row's SessionEnd. The client sends only `{ sessionId }` plus the
// ordinals the server itself issued, never atom ids; an ordinal resolves only
// against the server's own served-set row.
//
// Claude Code cancels a SessionEnd hook that runs past about 1.5 s, so the full
// report goes out each turn (`session-capture.mjs`); here it is usually a local
// scrape that matches it. Whatever did not land is closed by the next session's
// drain (`drainOtherSessions`).
// Runs in the user's Node: built-ins and `_shared.mjs` only. Any error is a no-op.

import {
  citationReportBody,
  citationReportKey,
  withSubagentServes,
} from './_citation-report.mjs';
import {
  adoptHookInput,
  markReported,
  markerPathFor,
  postJson,
  readAuthHeader,
  readMarker,
  readStdin,
  readSyncedConfig,
  scrapeSessionTranscript,
} from './_shared.mjs';
import { reportSessionEvent } from './_session-row.mjs';
import { pendingSubagentServes, settleSubagentServes } from './_subagent.mjs';

/** The payload, read once for the jobs at the bottom; null when stdin is not JSON. */
async function readPayload() {
  try {
    return JSON.parse(await readStdin());
  } catch {
    return null;
  }
}

async function main(payload) {
  const input = await payload;
  if (input === null) return;

  // Normalised at the entry like its three siblings. It is what sets the agent hint
  // `readAuthHeader` uses to pick the right bearer: a report that authenticated as the
  // wrong agent would close the session against a connection row it never used.
  const { sessionId, transcriptPath, event } = adoptHookInput(input);
  if (!sessionId) return;

  // A turn end is not a close. `providers/codex.ts` points this hook at `Stop` as
  // well, which fires every turn; the turn's report is `session-capture.mjs`'s, so
  // there is nothing left to do here. Codex sessions are closed by the next
  // session's drain, after `DRAIN_IDLE_MS` of silence.
  if (event === 'Stop') return;

  // Marker-gated: only a session that actually engaged (read a bundle → wrote a
  // marker) can report. No marker → this session never touched the backend (a
  // non-harbor repo, no egress) → nothing to close. Already reported → done.
  const marker = readMarker(markerPathFor(sessionId));
  if (!marker || marker.reported === true) return;

  const config = readSyncedConfig();
  if (!config) return;
  const authHeader = readAuthHeader();
  if (!authHeader) return; // can't reach the backend → next-session drain handles it

  // Citations: the ordinals the agent named, scraped from its own turns. `null`
  // (unreadable transcript) is not `[]`: sending `[]` would file a fabricated zero,
  // so the report goes without the field. The path comes from `adoptHookInput`, not
  // `input.transcript_path`, because the normaliser is where a host's spelling is known.
  const scrape = scrapeSessionTranscript(transcriptPath);
  // Subagent serves the last turn's report did not carry (`_subagent.mjs`).
  const subagents = pendingSubagentServes(sessionId);

  // The last turn's report already said all of it: close here, with no request, well inside
  // the time Claude Code gives this hook.
  if (
    scrape !== null &&
    subagents.length === 0 &&
    marker.reportKey ===
      citationReportKey(citationReportBody(sessionId, scrape), marker.deliveredAt)
  ) {
    markReported(sessionId);
    return;
  }

  const res = await postJson(
    `${config.apiBase}/context/session-report`,
    authHeader,
    withSubagentServes(
      scrape === null ? { sessionId } : citationReportBody(sessionId, scrape),
      subagents
    )
  );
  // On a confirmed 200, flip the marker so the next-session drain skips it. On
  // anything else it stays reported:false and the drain reinforces it later.
  if (res && res.status === 200) {
    markReported(sessionId);
    settleSubagentServes(sessionId, subagents);
  }
}

/**
 * The session row's SessionEnd, beside the report and not behind its marker: a
 * session this hook never reported still ended. Codex points this hook at `Stop`
 * as well, and that Stop is `session-capture.mjs`'s to send, so only a real
 * SessionEnd posts here. It may not land (Claude Code cancels this hook past
 * about 1.5 s, see the header); the row then reads `done` 30 minutes after the
 * last Stop.
 */
async function reportEnd(payload) {
  const input = await payload;
  if (input === null) return;
  const { sessionId, cwd, event } = adoptHookInput(input);
  if (event !== 'SessionEnd') return;
  await reportSessionEvent({ input, sessionId, cwd }, 'SessionEnd');
}

const payload = readPayload();
Promise.allSettled([main(payload), reportEnd(payload)]).then(() => process.exit(0));
