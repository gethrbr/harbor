// `embedQuery` with `paidEmbed: 'never'` (the app's recall preview): the
// hosted model is a paid, metered call, so the cache answers or nothing does;
// the local edition's model runs on the machine for free and still embeds.
const embedText = jest.fn();
jest.mock('@harbor/ai', () => ({
  embedText: (...args: unknown[]) => embedText(...args),
  maskIdentifiers: () => undefined,
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

type EmbedQuery = (
  this: unknown,
  query: string,
  workspaceId: string,
  opts?: { paidEmbed?: 'never' }
) => Promise<number[] | null>;

/** `embedQuery` and its cache, loaded under `edition`. */
function load(edition: 'local' | undefined): {
  embedQuery: EmbedQuery;
  cacheSet: (query: string, vec: number[]) => void;
} {
  let loaded: ReturnType<typeof load> | undefined;
  const before = process.env.HARBOR_EDITION;
  if (edition) process.env.HARBOR_EDITION = edition;
  else delete process.env.HARBOR_EDITION;
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports -- per-edition module load */
    const embeddings = require('@/services/knowledge-graph/embeddings');
    const config = require('@/services/knowledge-graph/config');
    /* eslint-enable @typescript-eslint/no-require-imports */
    loaded = {
      embedQuery: embeddings.embedQuery,
      cacheSet: config.queryEmbedCacheSet,
    };
  });
  if (before === undefined) delete process.env.HARBOR_EDITION;
  else process.env.HARBOR_EDITION = before;
  return loaded!;
}

/** The service `this`: only the meter is read. */
const embedMeter = jest.fn().mockResolvedValue(undefined);
const service = { embedMeter };

beforeEach(() => {
  embedText.mockReset();
  embedText.mockResolvedValue([0.1, 0.2, 0.3]);
  embedMeter.mockClear();
});

describe('embedQuery paidEmbed', () => {
  it('makes no paid call on the hosted model', async () => {
    const { embedQuery } = load(undefined);
    const vec = await embedQuery.call(service, 'use pnpm here', 'ws_1', {
      paidEmbed: 'never',
    });
    expect(vec).toBeNull();
    expect(embedText).not.toHaveBeenCalled();
    expect(embedMeter).not.toHaveBeenCalled();
  });

  it('answers from the cache on the hosted model', async () => {
    const { embedQuery, cacheSet } = load(undefined);
    cacheSet('use pnpm here', [1, 2, 3]);
    const vec = await embedQuery.call(service, 'use pnpm here', 'ws_1', {
      paidEmbed: 'never',
    });
    expect(vec).toEqual([1, 2, 3]);
    expect(embedText).not.toHaveBeenCalled();
  });

  it('still embeds on the local model, which costs nothing', async () => {
    const { embedQuery } = load('local');
    const vec = await embedQuery.call(service, 'use pnpm here', 'ws_1', {
      paidEmbed: 'never',
    });
    expect(vec).toEqual([0.1, 0.2, 0.3]);
    expect(embedText).toHaveBeenCalledTimes(1);
  });

  it('embeds as before when the caller may pay', async () => {
    const { embedQuery } = load(undefined);
    const vec = await embedQuery.call(service, 'use pnpm here', 'ws_1');
    expect(vec).toEqual([0.1, 0.2, 0.3]);
    expect(embedText).toHaveBeenCalledTimes(1);
  });
});
