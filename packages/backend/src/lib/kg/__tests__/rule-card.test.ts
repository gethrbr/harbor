// The card writer, one model call per twenty
// rules.
//
// `@harbor/ai` is the manual mock from jest.config `moduleNameMapper`,
// so `generateStructuredObject` is a jest.fn driven call by call.

import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import { KG_RULE_CARD_MODEL } from '@/lib/constants/kg-models';
import {
  cleanCard,
  RULE_CARD_BATCH,
  RULE_CARD_MAX_CHARS,
  writeRuleCards,
  type RuleCardItem,
} from '@/lib/kg/rule-card';

const PII = {
  posture: 'mask',
  context: {} as unknown as PIIMaskingContext,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const reply = (
  cards: Array<{ n: number; card: string }>
): { data: { cards: Array<{ n: number; card: string }> } } => ({
  data: { cards },
});

interface CallArg {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly pii: unknown;
  readonly temperature: number;
}
const callArg = (i: number): CallArg => mockGSO.mock.calls[i][0] as CallArg;

const items = (count: number): RuleCardItem[] =>
  Array.from({ length: count }, (_, i) => ({ id: `a${i}`, body: `rule ${i}` }));

describe('writeRuleCards', () => {
  beforeEach(() => mockGSO.mockReset());

  it('maps each numbered card back to its atom, on the configured model', async () => {
    mockGSO.mockResolvedValueOnce(
      reply([
        { n: 2, card: 'When formatting dates: use date-fns.' },
        { n: 1, card: 'When adding a table: write a migration.' },
      ])
    );

    const cards = await writeRuleCards({ items: items(2), pii: PII });

    expect([...cards]).toEqual([
      ['a1', 'When formatting dates: use date-fns.'],
      ['a0', 'When adding a table: write a migration.'],
    ]);
    expect(callArg(0)).toMatchObject({
      provider: KG_RULE_CARD_MODEL.provider,
      model: KG_RULE_CARD_MODEL.model,
      temperature: 0,
      pii: PII,
      prompt: '1. rule 0\n2. rule 1',
    });
  });

  it('sends one call per batch and numbers each batch from 1', async () => {
    const all = items(RULE_CARD_BATCH + 2);
    mockGSO
      .mockResolvedValueOnce(reply([{ n: 1, card: 'When a: b.' }]))
      .mockResolvedValueOnce(reply([{ n: 2, card: 'When c: d.' }]));

    const cards = await writeRuleCards({ items: all, pii: PII });

    expect(mockGSO).toHaveBeenCalledTimes(2);
    expect(callArg(1).prompt.split('\n')).toEqual([
      `1. rule ${RULE_CARD_BATCH}`,
      `2. rule ${RULE_CARD_BATCH + 1}`,
    ]);
    expect(cards.get('a0')).toBe('When a: b.');
    expect(cards.get(`a${RULE_CARD_BATCH + 1}`)).toBe('When c: d.');
  });

  it('drops an empty card and a number it never sent', async () => {
    mockGSO.mockResolvedValueOnce(
      reply([
        { n: 1, card: '   ' },
        { n: 7, card: 'When x: y.' },
      ])
    );

    const cards = await writeRuleCards({ items: items(1), pii: PII });

    expect(cards.size).toBe(0);
  });

  it('keeps going past a failed batch and does not throw', async () => {
    mockGSO
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(reply([{ n: 1, card: 'When c: d.' }]));

    const cards = await writeRuleCards({
      items: items(RULE_CARD_BATCH + 1),
      pii: PII,
    });

    expect([...cards]).toEqual([[`a${RULE_CARD_BATCH}`, 'When c: d.']]);
  });

  it('makes no call for no items', async () => {
    await expect(writeRuleCards({ items: [], pii: PII })).resolves.toEqual(
      new Map()
    );
    expect(mockGSO).not.toHaveBeenCalled();
  });
});

describe('cleanCard', () => {
  it('folds the card onto one line', () => {
    expect(cleanCard('  When a\n  task:  do b. ')).toBe('When a task: do b.');
  });

  it('cuts a long card at a word, inside the limit', () => {
    const long = `When ${'formatting '.repeat(30)}dates: use date-fns.`;
    const cut = cleanCard(long);
    expect(cut.length).toBeLessThanOrEqual(RULE_CARD_MAX_CHARS);
    expect(long.startsWith(cut)).toBe(true);
    expect(cut.endsWith('formatting')).toBe(true);
  });
});
