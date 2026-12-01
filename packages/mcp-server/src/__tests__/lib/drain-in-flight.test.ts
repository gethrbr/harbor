import { describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';

import { InFlightRequests, requestIdsIn } from '../../lib/in-flight-requests.js';
import { drainInFlight, type DrainableSession } from '../../lib/drain-in-flight.js';

/** Stands in for `http.ServerResponse`: the drain only ever listens for `close`. */
function fakeResponse(): { res: { on: (event: 'close', listener: () => void) => unknown }; close: () => void } {
  const listeners: Array<() => void> = [];
  return {
    res: {
      on: (event, listener) => {
        if (event === 'close') listeners.push(listener);
        return undefined;
      },
    },
    close: () => listeners.splice(0).forEach((listener) => listener()),
  };
}

const call = (id: RequestId): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'harbor_get_knowledge' },
});

describe('requestIdsIn', () => {
  it('takes a request, which is the only message that owes a reply', () => {
    expect(requestIdsIn(call(7))).toEqual([7]);
  });

  it('takes every request in a batch', () => {
    expect(requestIdsIn([call(1), call('two'), call(3)])).toEqual([1, 'two', 3]);
  });

  /**
   * A notification has no id and nobody is waiting on it; a response carries an
   * id but is an ANSWER, not a question. Tracking either would leave the drain
   * waiting out its whole grace for a client that wants nothing.
   */
  it.each([
    ['a notification', { jsonrpc: '2.0', method: 'notifications/initialized' }],
    ['a response', { jsonrpc: '2.0', id: 4, result: {} }],
    ['an id that is null', { jsonrpc: '2.0', id: null, method: 'tools/call' }],
    ['a body that is not a message', 'not json-rpc'],
    ['an empty batch', []],
    ['null', null],
  ])('ignores %s', (_label, body) => {
    expect(requestIdsIn(body)).toEqual([]);
  });
});

describe('InFlightRequests', () => {
  it('holds a request from the moment it arrives until its response closes', () => {
    const open = new InFlightRequests();
    const { res, close } = fakeResponse();

    open.track(call(1), res);
    expect(open.size, 'a call that has not been answered is in flight').toBe(1);
    expect(open.ids()).toEqual([1]);

    close();
    expect(open.size, 'the response closed, so nothing is owed').toBe(0);
  });

  it('keeps a numeric and a string id apart', () => {
    const open = new InFlightRequests();
    open.track(call(1), fakeResponse().res);
    open.track(call('1'), fakeResponse().res);
    expect(open.size).toBe(2);
  });

  it('drops a call whose client went away without an answer', () => {
    const open = new InFlightRequests();
    const { res, close } = fakeResponse();
    open.track(call(9), res);
    close();
    expect(open.size).toBe(0);
  });

  it('releases only the ids on the response that closed', () => {
    const open = new InFlightRequests();
    const first = fakeResponse();
    const second = fakeResponse();
    open.track([call(1), call(2)], first.res);
    open.track(call(3), second.res);

    first.close();
    expect(open.ids()).toEqual([3]);
  });
});

/** A session whose only real part is what the drain touches. */
function fakeSession(ids: RequestId[], send = vi.fn().mockResolvedValue(undefined)) {
  const open = new InFlightRequests();
  const closers: Array<() => void> = [];
  for (const id of ids) {
    const { res, close } = fakeResponse();
    open.track(call(id), res);
    closers.push(close);
  }
  return {
    session: { inFlight: open, transport: { send } } satisfies DrainableSession,
    send,
    finish: (index: number) => closers[index](),
  };
}

describe('drainInFlight', () => {
  it('returns at once when nothing is running', async () => {
    const { session, send } = fakeSession([]);
    const started = Date.now();

    const result = await drainInFlight([['s1', session]], { graceMs: 5_000, pollMs: 10 });

    expect(result).toMatchObject({ startedWith: 0, completed: 0, answered: 0 });
    expect(send, 'there was nothing to answer').not.toHaveBeenCalled();
    expect(
      Date.now() - started,
      'an idle server must not pay the grace period on every deploy',
    ).toBeLessThan(1_000);
  });

  it('waits for a call that is still running, and never answers it', async () => {
    const { session, send, finish } = fakeSession([1]);
    setTimeout(() => finish(0), 40);

    const result = await drainInFlight([['s1', session]], { graceMs: 5_000, pollMs: 10 });

    expect(result).toMatchObject({ startedWith: 1, completed: 1, answered: 0 });
    expect(
      send,
      'the call finished on its own: an error after the result would be a second reply',
    ).not.toHaveBeenCalled();
    expect(result.waitedMs, 'it returned when the call ended, not at the deadline').toBeLessThan(
      2_000,
    );
  });

  /**
   * The finding itself. Without this the client gets a closed stream and no
   * answer, and waits for a timeout it will never reach.
   */
  it('answers a call that outlives the grace with a retryable JSON-RPC error', async () => {
    const { session, send } = fakeSession([42]);

    const result = await drainInFlight([['s1', session]], { graceMs: 30, pollMs: 10 });

    expect(result).toMatchObject({ startedWith: 1, completed: 0, answered: 1 });
    expect(send).toHaveBeenCalledTimes(1);

    const [message, options] = send.mock.calls[0] as [JSONRPCMessage, { relatedRequestId: RequestId }];
    expect(
      message,
      'an error with the wrong id answers nobody: the client matches on it',
    ).toMatchObject({
      jsonrpc: '2.0',
      id: 42,
      error: { code: -32000 },
    });
    expect(
      options.relatedRequestId,
      'without this the SDK has no stream to write the error to',
    ).toBe(42);
    expect(String((message as { error: { message: string } }).error.message)).toMatch(/retry/i);
  });

  it('answers every open call on every session, not just the first', async () => {
    // A loop that breaks early, or that fires the sends without awaiting them,
    // still answers session one and would pass a single-session test.
    const sessions = [
      ['s1', fakeSession([1, 2])],
      ['s2', fakeSession([3])],
      ['s3', fakeSession([4, 5, 6])],
    ] as const;

    const result = await drainInFlight(
      sessions.map(([id, made]) => [id, made.session]),
      { graceMs: 20, pollMs: 5 },
    );

    expect(result).toMatchObject({ startedWith: 6, answered: 6 });
    expect(sessions.map(([, made]) => made.send.mock.calls.length)).toEqual([2, 1, 3]);
  });

  it('keeps going when a stream the client already abandoned refuses the error', async () => {
    const broken = vi.fn().mockRejectedValue(new Error('stream closed'));
    const first = fakeSession([1], broken);
    const second = fakeSession([2]);
    const onSendError = vi.fn();

    const result = await drainInFlight(
      [
        ['s1', first.session],
        ['s2', second.session],
      ],
      { graceMs: 20, pollMs: 5, onSendError },
    );

    expect(second.send, 'one dead stream must not strand the next session').toHaveBeenCalledTimes(1);
    expect(result.answered, 'a send that threw answered nobody').toBe(1);
    expect(onSendError).toHaveBeenCalledWith('s1', 1, expect.any(Error));
  });

  it('gives up at the deadline rather than waiting for a call that never ends', async () => {
    const { session } = fakeSession([1]);
    const started = Date.now();

    const result = await drainInFlight([['s1', session]], { graceMs: 60, pollMs: 10 });

    // The upper bound is the one that matters: SIGKILL is what waits behind it.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.answered).toBe(1);
  });
});
