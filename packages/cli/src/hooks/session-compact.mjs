#!/usr/bin/env node
// The host said it threw this session's context away. Latch it.
//
// The one hook in this set that injects nothing. It writes a flag and exits; a
// later event reads it and re-serves the bundle (the next `UserPromptSubmit` under
// Claude and Codex; the next prompt or edit under Cursor). A host event that can
// carry `additionalContext` and one that cannot set the same latch.
//
// Events: Codex `PostCompact`, Claude Code `SessionStart` with `source: "compact"`
// (a backstop to the transcript detector), Cursor `preCompact` (its only spelling).
// Latching before a compaction is safe because nothing reads the latch until a
// later event. Fails silent, always exit 0.

import { geminiWillCompress } from './_host.mjs';
import {
  adoptHookInput,
  hostIsGemini,
  readStdin,
  rearmCaptureMarker,
  updateMarkerRecall,
} from './_shared.mjs';

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return; // no / non-JSON stdin (a manual TTY run) → nothing to do
  }

  const { sessionId, event } = adoptHookInput(input);
  if (!sessionId) return;

  // **`SessionStart` fires on four different things and only one of them is a
  // context loss.** `startup` and `clear` open a session with no marker at all,
  // so a latch would be written for a session that has nothing to lose;
  // `resume` restores the transcript INTO the context, which is the opposite of
  // losing it. Latching all four would re-serve a full bundle on every session
  // open - a cost with no defect behind it.
  if (event === 'SessionStart' && input?.source !== 'compact') return;
  // Gemini CLI fires PreCompress before every automatic check, compressing or not
  // (`geminiWillCompress`): only a real compression is a context loss.
  if (hostIsGemini() && !geminiWillCompress(input, typeof input?.cwd === 'string' ? input.cwd : process.cwd())) return;

  // `barAt: null`: the compaction took `captureBar()` too, so the Stop hook's short
  // capture line (`captureBarHeld`) waits until a prompt sends the bar again. Dropped
  // here rather than read off the latch, because under Cursor an edit clears the
  // latch without re-sending the bar.
  updateMarkerRecall(sessionId, { contextReset: true, barAt: null });

  // The same signal feeds both halves of the loop. Recall re-serves the bundle the
  // compaction took away; capture re-opens a latch that would otherwise stay closed.
  // This re-arms, it does not fire: `session-capture.mjs` still runs every gate,
  // measured from the `rearmedAt` stamped here. A no-op for a session with no latch.
  rearmCaptureMarker(sessionId);
}

main().then(
  () => process.exit(0),
  () => process.exit(0)
);
