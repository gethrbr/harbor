// Shutdown step zero: let the calls already running finish, then answer the
// ones that did not.
//
// The SDK's `close()` ends a stream without answering the request on it, so a
// client mid-`tools/call` would wait out its own timeout. Sending a JSON-RPC
// error for each open id turns that hang into a fast failure that can be
// retried. The grace period lets short calls complete without noticing.
//
// The budget lives with the constants in `index.ts`.

import { ErrorCode, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js';

/** What the drain needs of a session. `index.ts`'s `SessionEntry` satisfies it. */
export interface DrainableSession {
  inFlight: { readonly size: number; ids(): RequestId[] };
  transport: {
    send(message: JSONRPCMessage, options?: { relatedRequestId?: RequestId }): Promise<void>;
  };
}

export interface DrainOptions {
  /** How long in-flight calls may keep running before they are answered with an error. */
  graceMs: number;
  /** How often to re-count. 100ms is well under the noise in any real call. */
  pollMs?: number;
  /** Reported per failed send; a send that throws must not abort the drain. */
  onSendError?: (sessionId: string, id: RequestId, error: unknown) => void;
}

export interface DrainResult {
  /** Requests in flight when the drain started. */
  startedWith: number;
  /** Requests that finished on their own inside the grace. */
  completed: number;
  /** Requests that were still open at the deadline and were answered with an error. */
  answered: number;
  /** How long the wait actually took, so the caller can log it. */
  waitedMs: number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    // `unref` so a pending poll can never be the reason the process lingers.
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });

function countInFlight(sessions: Iterable<[string, DrainableSession]>): number {
  let total = 0;
  for (const [, session] of sessions) total += session.inFlight.size;
  return total;
}

/**
 * `ConnectionClosed` (-32000) rather than a timeout code, because that is
 * what the client SDK itself raises when a transport goes away with requests
 * pending: a client that already handles one handles this. The text is written
 * for the agent that reads it, since that agent decides whether to retry.
 */
function restartError(id: RequestId): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: ErrorCode.ConnectionClosed,
      message:
        'Harbor is restarting and this call was not completed. Nothing was lost: retry it.',
    },
  };
}

export async function drainInFlight(
  sessions: Iterable<[string, DrainableSession]>,
  { graceMs, pollMs = 100, onSendError }: DrainOptions,
): Promise<DrainResult> {
  const startedAt = Date.now();
  const startedWith = countInFlight(sessions);

  while (countInFlight(sessions) > 0 && Date.now() - startedAt < graceMs) {
    await sleep(Math.min(pollMs, Math.max(0, graceMs - (Date.now() - startedAt))));
  }

  const waitedMs = Date.now() - startedAt;
  const stillOpen = countInFlight(sessions);
  let answered = 0;

  // Snapshot the ids before sending: `send` resolves the response stream, which
  // fires the `close` listener that mutates the very map being walked.
  for (const [sessionId, session] of sessions) {
    for (const id of session.inFlight.ids()) {
      try {
        await session.transport.send(restartError(id), { relatedRequestId: id });
        answered += 1;
      } catch (error) {
        // A stream the client already abandoned throws here. It is the good
        // case - nobody is waiting - and it must not stop the next session
        // from being answered.
        onSendError?.(sessionId, id, error);
      }
    }
  }

  // `completed` is measured at the deadline rather than derived from
  // `answered`: a send that throws still leaves a request that did not complete.
  return { startedWith, completed: Math.max(0, startedWith - stillOpen), answered, waitedMs };
}
