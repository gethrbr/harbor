/**
 * `rerankCandidates` on its own: where the previous turn goes in the reader's
 * prompt. The stage around it (modes, the bar, the deadline) is
 * `knowledge-graph.rerank.test.ts`.
 */
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('@harbor/ai');

import { generateStructuredObject, type PiiPosture } from '@harbor/ai';
import {
  RERANK_CONVERSATION_CHARS,
  rerankCandidates,
  type RerankCandidate,
} from '@/lib/kg/rerank';

const gen = generateStructuredObject as jest.MockedFunction<
  typeof generateStructuredObject
>;

const PII = { posture: 'mask', context: {} } as unknown as PiiPosture;
const MODEL = { provider: 'openai', model: 'gpt-test' } as const;

function facts(count: number): RerankCandidate[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `ka_${i + 1}`,
    type: 'convention',
    body: `Fact number ${i + 1} about the ingest queue.`,
  }));
}

function promptOf(call: number): string {
  return (gen.mock.calls[call][0] as { prompt: string }).prompt;
}

function linesOf(prompt: string): string[] {
  return prompt.split('FACTS TO SCORE:')[1].trim().split('\n');
}

/** Scores every fact by the number in its body, so each id's score is known. */
function scoreByFactNumber(): void {
  gen.mockImplementation(async (args: unknown) => {
    const lines = linesOf((args as { prompt: string }).prompt);
    return {
      data: Object.fromEntries(
        lines.map((line, i) => [
          `f${i + 1}`,
          Number(/Fact number (\d+)/.exec(line)?.[1]) % 11,
        ])
      ),
    } as never;
  });
}

afterEach(() => gen.mockReset());

describe('the previous turn', () => {
  it('sits between the task and the facts, labelled as context', async () => {
    scoreByFactNumber();
    await rerankCandidates({
      query: 'so how do we fix it',
      conversation:
        'User: the ingest queue stalls every night\nAssistant: The Jira sync holds the lock for 40 minutes.',
      candidates: facts(12),
      pii: PII,
      model: MODEL,
    });
    expect(promptOf(0)).toMatch(
      /^TASK THE ENGINEER IS STARTING:\nso how do we fix it\n\nEARLIER IN THIS CONVERSATION \(only to understand what the task refers to, it is not the task\):\nUser: the ingest queue stalls every night\nAssistant: The Jira sync holds the lock for 40 minutes\.\n\nFACTS TO SCORE:\n/
    );
  });

  it('is cut to its budget', async () => {
    scoreByFactNumber();
    await rerankCandidates({
      query: 'so how do we fix it',
      conversation: 'x'.repeat(RERANK_CONVERSATION_CHARS + 500),
      candidates: facts(2),
      pii: PII,
      model: MODEL,
    });
    const earlier = promptOf(0)
      .split('it is not the task):\n')[1]
      .split('\n\nFACTS TO SCORE:')[0];
    expect(earlier).toHaveLength(RERANK_CONVERSATION_CHARS);
  });

  it('leaves the prompt exactly as it was when there is none, or only whitespace', async () => {
    scoreByFactNumber();
    for (const conversation of [undefined, '   \n ']) {
      gen.mockClear();
      await rerankCandidates({
        query: 'why does the ingest queue stall',
        conversation,
        candidates: facts(1),
        pii: PII,
        model: MODEL,
      });
      expect(promptOf(0)).toBe(
        'TASK THE ENGINEER IS STARTING:\nwhy does the ingest queue stall\n\nFACTS TO SCORE:\nf1. [convention] Fact number 1 about the ingest queue.'
      );
    }
  });
});
