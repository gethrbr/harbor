import { hedgedCall } from '../hedged-call';

/** A call that answers `value` after `ms`, or fails with `error` after `ms`. */
function after<T>(ms: number, value: T): () => Promise<T> {
  return () => new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('hedgedCall', () => {
  it('makes one call when the first answers in time', async () => {
    const call = jest.fn(after(300, 'first'));
    const pending = hedgedCall(call, 1_000);
    await jest.advanceTimersByTimeAsync(300);
    await expect(pending).resolves.toEqual({
      value: 'first',
      hedged: false,
      winner: 'first',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('sends a second copy after the silence, and takes it when it answers first', async () => {
    const call = jest
      .fn<Promise<string>, []>()
      .mockImplementationOnce(after(5_400, 'slow'))
      .mockImplementationOnce(after(400, 'backup'));
    const pending = hedgedCall(call, 1_000);
    await jest.advanceTimersByTimeAsync(999);
    expect(call).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(400);
    await expect(pending).resolves.toEqual({
      value: 'backup',
      hedged: true,
      winner: 'second',
    });
  });

  it('takes the first when it still answers before the backup', async () => {
    const call = jest
      .fn<Promise<string>, []>()
      .mockImplementationOnce(after(1_200, 'first'))
      .mockImplementationOnce(after(900, 'backup'));
    const pending = hedgedCall(call, 1_000);
    await jest.advanceTimersByTimeAsync(1_200);
    await expect(pending).resolves.toEqual({
      value: 'first',
      hedged: true,
      winner: 'first',
    });
  });

  it('does not send a backup for a call that fails fast', async () => {
    const call = jest.fn(() => Promise.reject(new Error('401')));
    const pending = hedgedCall(call, 1_000);
    const settled = expect(pending).rejects.toThrow('401');
    await jest.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting for the other copy when one of two fails', async () => {
    const call = jest
      .fn<Promise<string>, []>()
      .mockImplementationOnce(after(3_000, 'first'))
      .mockImplementationOnce(() => Promise.reject(new Error('503')));
    const pending = hedgedCall(call, 1_000);
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toMatchObject({ value: 'first' });
  });

  it('fails only when both copies failed, with the last error', async () => {
    const call = jest
      .fn<Promise<string>, []>()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('first')), 2_000)
          )
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('second')), 1_500)
          )
      );
    const pending = hedgedCall(call, 1_000);
    const settled = expect(pending).rejects.toThrow('second');
    await jest.advanceTimersByTimeAsync(2_500);
    await settled;
  });
});
