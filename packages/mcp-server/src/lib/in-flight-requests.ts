// The JSON-RPC requests a session has accepted and not yet answered.
//
// Closing a transport does not answer the requests on it, and the shutdown
// drain in `index.ts` can only answer a call it can name: a JSON-RPC error
// must carry the `id` of its request. So the open ids are kept per session as
// they pass through the POST handler.
//
// Ids only: the set is walked during shutdown, so it holds no request body,
// response object or agent arguments.

import type { RequestId } from '@modelcontextprotocol/sdk/types.js';

/** The one thing the tracker needs from an `http.ServerResponse`. */
export interface ClosableResponse {
  on(event: 'close', listener: () => void): unknown;
}

/**
 * `1` and `"1"` are different JSON-RPC ids and must not share a slot, so the
 * type goes in the key. A client that reuses one id for two concurrent requests
 * on one session is already outside the spec; it would lose one entry here and
 * get the ordinary silent close.
 */
function slot(id: RequestId): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * A JSON-RPC request - something that owes the client a reply. A
 * notification carries a `method` and no `id`; a response carries an `id` and
 * no `method`. Only the first kind can be left hanging, and only the first kind
 * belongs here.
 */
function isRequest(message: unknown): message is { method: string; id: RequestId } {
  if (typeof message !== 'object' || message === null) return false;
  const candidate = message as { method?: unknown; id?: unknown };
  if (typeof candidate.method !== 'string') return false;
  return typeof candidate.id === 'string' || typeof candidate.id === 'number';
}

/** Every request id in a parsed POST body, which may be one message or a batch. */
export function requestIdsIn(body: unknown): RequestId[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter(isRequest).map((message) => message.id);
}

export class InFlightRequests {
  private readonly open = new Map<string, RequestId>();

  get size(): number {
    return this.open.size;
  }

  ids(): RequestId[] {
    return [...this.open.values()];
  }

  /**
   * Register every request in `body`, and drop them when `res` closes.
   *
   * `close`, not `finish`: `close` also fires when the client goes away
   * mid-call, so an abandoned request is not carried forever.
   */
  track(body: unknown, res: ClosableResponse): void {
    const ids = requestIdsIn(body);
    if (ids.length === 0) return;

    for (const id of ids) this.open.set(slot(id), id);
    res.on('close', () => {
      for (const id of ids) this.open.delete(slot(id));
    });
  }
}
