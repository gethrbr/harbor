// The help-kind labeller, one model call per twenty rules.
//
// `@harbor/ai` is the manual mock from jest.config `moduleNameMapper`,
// so `generateStructuredObject` is a jest.fn driven call by call.

import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import { KG_HELP_KIND_MODEL } from '@/lib/constants/kg-models';
import {
  HELP_KIND_BATCH,
  isHelpKind,
  labelHelpKinds,
  type HelpKind,
  type HelpKindItem,
} from '@/lib/kg/help-kind';

const PII = {
  posture: 'mask',
  context: {} as unknown as PIIMaskingContext,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const reply = (
  labels: Array<{ n: number; kind: HelpKind }>
): { data: { labels: Array<{ n: number; kind: HelpKind }> } } => ({
  data: { labels },
});

interface CallArg {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly pii: unknown;
  readonly temperature: number;
}
const callArg = (i: number): CallArg => mockGSO.mock.calls[i][0] as CallArg;

const items = (count: number): HelpKindItem[] =>
  Array.from({ length: count }, (_, i) => ({ id: `a${i}`, body: `rule ${i}` }));

describe('labelHelpKinds', () => {
  beforeEach(() => mockGSO.mockReset());

  it('maps each numbered answer back to its atom, on the configured model', async () => {
    mockGSO.mockResolvedValueOnce(
      reply([
        { n: 2, kind: 'style' },
        { n: 1, kind: 'mechanism' },
      ])
    );

    const labels = await labelHelpKinds({ items: items(2), pii: PII });

    expect([...labels]).toEqual([
      ['a1', 'style'],
      ['a0', 'mechanism'],
    ]);
    expect(callArg(0)).toMatchObject({
      provider: KG_HELP_KIND_MODEL.provider,
      model: KG_HELP_KIND_MODEL.model,
      temperature: 0,
      pii: PII,
      prompt: '1. rule 0\n2. rule 1',
    });
  });

  it('sends one call per batch and numbers each batch from 1', async () => {
    const all = items(HELP_KIND_BATCH + 3);
    mockGSO
      .mockResolvedValueOnce(reply([{ n: 1, kind: 'decision' }]))
      .mockResolvedValueOnce(reply([{ n: 1, kind: 'gotcha' }]));

    const labels = await labelHelpKinds({ items: all, pii: PII });

    expect(mockGSO).toHaveBeenCalledTimes(2);
    expect(callArg(1).prompt.split('\n')).toEqual([
      `1. rule ${HELP_KIND_BATCH}`,
      `2. rule ${HELP_KIND_BATCH + 1}`,
      `3. rule ${HELP_KIND_BATCH + 2}`,
    ]);
    expect(labels.get('a0')).toBe('decision');
    expect(labels.get(`a${HELP_KIND_BATCH}`)).toBe('gotcha');
  });

  it('ignores a number it never sent and keeps the first answer for a repeated one', async () => {
    mockGSO.mockResolvedValueOnce(
      reply([
        { n: 0, kind: 'style' },
        { n: 3, kind: 'style' },
        { n: 1, kind: 'decision' },
        { n: 1, kind: 'process_advice' },
      ])
    );

    const labels = await labelHelpKinds({ items: items(2), pii: PII });

    expect([...labels]).toEqual([['a0', 'decision']]);
  });

  it('flattens a rule to one line and cuts a long one', async () => {
    mockGSO.mockResolvedValueOnce(reply([]));
    await labelHelpKinds({
      items: [
        { id: 'x', body: `  first line\n\n  second\tline ${'y'.repeat(2000)}` },
      ],
      pii: PII,
    });
    const line = callArg(0).prompt;
    expect(line.startsWith('1. first line second line y')).toBe(true);
    expect(line).not.toContain('\n');
    expect(line.length).toBe('1. '.length + 1200);
  });

  it('a failed batch is left unlabelled and the next batch still runs', async () => {
    mockGSO
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(reply([{ n: 1, kind: 'external_fact' }]));

    const labels = await labelHelpKinds({
      items: items(HELP_KIND_BATCH + 1),
      pii: PII,
    });

    expect([...labels]).toEqual([[`a${HELP_KIND_BATCH}`, 'external_fact']]);
  });

  it('makes no call for no items', async () => {
    await expect(labelHelpKinds({ items: [], pii: PII })).resolves.toEqual(
      new Map()
    );
    expect(mockGSO).not.toHaveBeenCalled();
  });
});

describe('isHelpKind', () => {
  it('accepts the eight kinds and nothing else', () => {
    expect(isHelpKind('process_advice')).toBe(true);
    expect(isHelpKind('number_or_url')).toBe(true);
    expect(isHelpKind('convention')).toBe(false);
    expect(isHelpKind(undefined)).toBe(false);
  });
});
