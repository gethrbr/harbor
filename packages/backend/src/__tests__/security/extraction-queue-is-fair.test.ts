import { EventEmitter } from 'events';

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

/** A child that reports back only when told to. */
class MockChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  /** The file it was handed, which the tests name `A1`, `B1`, … */
  input = '';
  done = false;
  readonly stdin = {
    on: (): void => undefined,
    end: (buffer: Buffer): void => {
      this.input = buffer.toString('utf8');
    },
  };
  kill(): boolean {
    return true;
  }
  finish(): void {
    this.done = true;
    this.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({ result: { text: this.input, messages: [] } })
      )
    );
    this.emit('close', 0, null);
  }
  crash(): void {
    this.done = true;
    this.emit('close', 1, null);
  }
}

const mockChildren: MockChild[] = [];
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: (): MockChild => {
    const child = new MockChild();
    mockChildren.push(child);
    return child;
  },
}));

import {
  extractInChild,
  ExtractionBusyError,
  MAX_FILES_PER_WORKSPACE,
  MAX_FILES_WAITING,
} from '@/lib/utils/isolated-extraction';

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

type State = 'pending' | 'resolved' | 'rejected';

/** Where each promise stands once the queue has had a turn. */
async function states(promises: Promise<unknown>[]): Promise<State[]> {
  const seen: State[] = promises.map(() => 'pending');
  promises.forEach((promise, i) =>
    promise.then(
      () => (seen[i] = 'resolved'),
      () => (seen[i] = 'rejected')
    )
  );
  await flush();
  return seen;
}

/** Let every child run to the end, one at a time, as the real queue would. */
async function drain(): Promise<void> {
  await flush();
  for (;;) {
    const running = mockChildren.find((child) => !child.done);
    if (!running) return;
    running.finish();
    await flush();
  }
}

const submit = (workspaceId: string, name: string): Promise<unknown> =>
  extractInChild('docx', Buffer.from(name), workspaceId);

describe('the extraction queue is shared fairly', () => {
  beforeEach(() => {
    mockChildren.length = 0;
  });

  afterEach(async () => {
    // A test that failed half way must not leave work for the next one.
    await drain();
  });

  it('serves another workspace next, however many files the first has waiting', async () => {
    const backlog = Array.from({ length: MAX_FILES_PER_WORKSPACE }, (_, i) =>
      submit('ws-a', `A${i + 1}`)
    );
    const other = submit('ws-b', 'B1');
    await drain();
    await Promise.all([...backlog, other]);

    expect(mockChildren.map((child) => child.input)).toEqual([
      'A1',
      'B1',
      ...Array.from(
        { length: MAX_FILES_PER_WORKSPACE - 1 },
        (_, i) => `A${i + 2}`
      ),
    ]);
  });

  it('takes turns across three workspaces, whoever queued first', async () => {
    // A queues all three before B or C arrives. Each still waits behind at
    // most one file from each other workspace.
    const files = [
      submit('ws-a', 'A1'),
      submit('ws-a', 'A2'),
      submit('ws-a', 'A3'),
      submit('ws-b', 'B1'),
      submit('ws-b', 'B2'),
      submit('ws-c', 'C1'),
    ];
    await drain();
    await Promise.all(files);

    expect(mockChildren.map((child) => child.input)).toEqual([
      'A1',
      'B1',
      'C1',
      'A2',
      'B2',
      'A3',
    ]);
  });

  it("refuses a workspace's files past its share at once, and still takes another's", async () => {
    const flood = Array.from({ length: 30 }, (_, i) =>
      submit('ws-a', `A${i + 1}`)
    );
    const seen = await states(flood);

    expect(seen.filter((state) => state === 'pending')).toHaveLength(
      MAX_FILES_PER_WORKSPACE
    );
    expect(seen.filter((state) => state === 'rejected')).toHaveLength(
      30 - MAX_FILES_PER_WORKSPACE
    );
    const refusal = await flood[flood.length - 1].catch((error) => error);
    expect(refusal).toBeInstanceOf(ExtractionBusyError);
    expect(refusal).toMatchObject({ statusCode: 429 });

    const other = submit('ws-b', 'B1');
    expect(await states([other])).toEqual(['pending']);
    await drain();
    await expect(other).resolves.toMatchObject({ text: 'B1' });
  });

  it('gives a workspace its share back as its files finish, crashed or not', async () => {
    const outcomes = Array.from({ length: MAX_FILES_PER_WORKSPACE }, (_, i) =>
      submit('ws-a', `A${i + 1}`).then(
        () => 'resolved',
        () => 'rejected'
      )
    );
    await flush();
    for (let i = 0; i < MAX_FILES_PER_WORKSPACE; i++) {
      mockChildren[i].crash();
      await flush();
    }
    expect(await Promise.all(outcomes)).toEqual(outcomes.map(() => 'rejected'));

    const again = submit('ws-a', 'A-again');
    expect(await states([again])).toEqual(['pending']);
  });

  it('bounds the line across all workspaces', async () => {
    // One runs, MAX_FILES_WAITING wait, and the next is turned away.
    const many = Array.from({ length: MAX_FILES_WAITING + 2 }, (_, i) =>
      submit(`ws-${i}`, `W${i}`)
    );
    const seen = await states(many);

    expect(seen.slice(0, MAX_FILES_WAITING + 1)).toEqual(
      Array.from({ length: MAX_FILES_WAITING + 1 }, () => 'pending')
    );
    expect(seen[MAX_FILES_WAITING + 1]).toBe('rejected');
    await expect(many[MAX_FILES_WAITING + 1]).rejects.toBeInstanceOf(
      ExtractionBusyError
    );
  });
});
