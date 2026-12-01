import { readFileSync } from 'fs';
import { join } from 'path';

import {
  MIN_QUERY_TERMS,
  assessTurnGate,
  isHarborEchoTurn,
  isMachineTurn,
} from '@/lib/kg/turn-gate';
import { defaultTokenize } from '@/services/knowledge-graph.service';

// ── the real shapes ──────────────────────────────────────────────────────────

/** A background-command report, as the harness re-invokes the agent with it. */
const NOTIFICATION_WITH_TOOL_ID = `Task notification
id: bdr3eu2cu
tool: toolu_011ghwqhfhczdbfdcanyiwyu
output file: /private/tmp/claude-501/users/dev/harbor/1860980d-fa61-43f3-b80e-b283eacdd195/tasks
status: killed
summary: Background command "start frontend dev server 5174" stopped`;

const NOTIFICATION_XML = `<task-notification>
<task-id>bo0dh0t93</task-id>
<tool-use-id>toolu_012YHJoPUAiXWSTcjrJ7gNx2</tool-use-id>
<status>completed</status>
</task-notification>`;

/** `queryTokens` exactly as recorded for the row above. */
const NOTIFICATION_TOKENS = [
  'task',
  'notification',
  'id',
  'bdr3eu2cu',
  'tool',
  'toolu',
  '011ghwqhfhczdbfdcanyiwyu',
  'output',
  'file',
  'private',
  'tmp',
  'claude',
  '501',
  'users',
  'dev',
  'harbor',
  '1860980d',
  'fa61',
  '43f3',
  'b80e',
  'b283eacdd195',
  'tasks',
  'status',
  'killed',
  'summary',
  'background',
  'command',
  'start',
  'frontend',
  'dev',
  'server',
  '5174',
  'stopped',
];

const MONITOR_TOKENS = [
  'task',
  'notification',
  'id',
  'bccbgvjq1',
  'summary',
  'monitor',
  'event',
  'ci',
  'check',
  'results',
  'landing',
  'pr',
  '400',
  'backend',
  'build',
  'pass',
  'user',
  'act',
  'send',
  'pushnotification',
  'routine',
  'benign',
  'output',
  'doesn',
];

describe('isMachineTurn', () => {
  it('catches the harness notification in either serialisation', () => {
    expect(isMachineTurn({ text: NOTIFICATION_WITH_TOOL_ID })).toBe(true);
    expect(isMachineTurn({ text: NOTIFICATION_XML })).toBe(true);
  });

  it('catches it from the recorded tokens alone: history has no raw text', () => {
    expect(isMachineTurn({ tokens: NOTIFICATION_TOKENS })).toBe(true);
    expect(isMachineTurn({ tokens: MONITOR_TOKENS })).toBe(true);
  });

  it('needs BOTH markers to cover the class: neither alone does', () => {
    // The Monitor row carries no `toolu_` id at all…
    expect(MONITOR_TOKENS).not.toContain('toolu');
    expect(isMachineTurn({ tokens: MONITOR_TOKENS })).toBe(true);
    // …and a `toolu_` id can arrive without the notification framing.
    expect(
      isMachineTurn({ text: 'retry toolu_01wuwnm37akpvk6868sb9zme please' })
    ).toBe(true);
  });

  it('does NOT fire on a human turn that merely talks about tools or tasks', () => {
    for (const human of [
      'how do we handle prisma migrations',
      'fix the failing test in the connector suite',
      'add a task notification banner to the settings page',
      'the tool output was empty, what should the status field say',
      'summarise the id column changes',
    ]) {
      expect(isMachineTurn({ text: human })).toBe(false);
    }
  });

  it('does NOT fire when a person quotes a notification UNDER a real question', () => {
    // Anchored to the start of the turn on purpose: the question is the turn.
    const pasted = `why did this fail?\n\nTask notification\nid: bccbgvjq1\nstatus: killed`;
    expect(isMachineTurn({ text: pasted })).toBe(false);
  });

  it('does not treat the bare word "toolu" as an identifier', () => {
    expect(
      isMachineTurn({ tokens: ['toolu', 'is', 'a', 'weird', 'name'] })
    ).toBe(false);
  });

  it('is false on empty input rather than throwing', () => {
    expect(isMachineTurn({})).toBe(false);
    expect(isMachineTurn({ text: '', tokens: [] })).toBe(false);
  });
});

describe('assessTurnGate: the term floor', () => {
  it('is OFF by default: the measured cut suppresses a control query', () => {
    // `defaultTokenize('how do we handle prisma')` → `['handle','prisma']`, and
    // that string is one of W5's four control queries. Shipping `< 3` on by
    // default would fail the wave's own falsifier, so the knob defaults to 0.
    expect(MIN_QUERY_TERMS).toBe(0);
    expect(
      assessTurnGate({
        text: 'how do we handle prisma',
        tokens: ['handle', 'prisma'],
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: false, reason: null });
  });

  it('exempts the hint-less path: no query is not a short query', () => {
    // The recency-tag fallback has no terms to count; gating it on term count
    // would silence a path that never had a query in the first place.
    expect(assessTurnGate({ tokens: [], hasQuery: false })).toEqual({
      suppressRanked: false,
      reason: null,
    });
  });

  it('reports a machine turn as `machine-turn` even though it is also long', () => {
    const verdict = assessTurnGate({
      text: NOTIFICATION_WITH_TOOL_ID,
      tokens: NOTIFICATION_TOKENS,
      hasQuery: true,
    });
    expect(verdict).toEqual({ suppressRanked: true, reason: 'machine-turn' });
    // …and it is long, so no term floor of 3 or 5 would catch it.
    expect(NOTIFICATION_TOKENS.length).toBeGreaterThan(5);
  });

  it('passes a substantive turn through the gate', () => {
    for (const turn of [
      'how should a new API route handle auth',
      'add a new column to the prisma schema',
      'fix the failing test in the connector suite',
    ]) {
      const verdict = assessTurnGate({
        text: turn,
        tokens: turn.split(' '),
        hasQuery: true,
      });
      expect(verdict.suppressRanked).toBe(false);
    }
  });
});

describe('assessTurnGate: the knob', () => {
  const ENV = process.env.KG_TURN_GATE_MIN_QUERY_TERMS;
  afterEach(() => {
    if (ENV === undefined) delete process.env.KG_TURN_GATE_MIN_QUERY_TERMS;
    else process.env.KG_TURN_GATE_MIN_QUERY_TERMS = ENV;
    jest.resetModules();
  });

  it('`KG_TURN_GATE_MIN_QUERY_TERMS=3` enables the measured cut', () => {
    process.env.KG_TURN_GATE_MIN_QUERY_TERMS = '3';
    jest.resetModules();

    const reloaded =
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- a fresh copy after resetModules
      require('@/lib/kg/turn-gate') as typeof import('@/lib/kg/turn-gate');
    expect(reloaded.MIN_QUERY_TERMS).toBe(3);
    expect(
      reloaded.assessTurnGate({
        text: 'continue',
        tokens: ['continue'],
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: true, reason: 'few-terms' });
    // The cut is `< 3`, not `<= 3`.
    expect(
      reloaded.assessTurnGate({
        tokens: ['prisma', 'migration', 'column'],
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: false, reason: null });
    expect(
      reloaded.assessTurnGate({
        text: 'how do we handle prisma',
        tokens: ['handle', 'prisma'],
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: true, reason: 'few-terms' });
  });

  it('the structural cut is NOT a knob and stays on with the floor disabled', () => {
    process.env.KG_TURN_GATE_MIN_QUERY_TERMS = '0';
    jest.resetModules();

    const reloaded =
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- a fresh copy after resetModules
      require('@/lib/kg/turn-gate') as typeof import('@/lib/kg/turn-gate');
    expect(
      reloaded.assessTurnGate({
        text: NOTIFICATION_WITH_TOOL_ID,
        tokens: NOTIFICATION_TOKENS,
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: true, reason: 'machine-turn' });
  });
});

// ── harbor asking harbor ─────────────────────────────────────────────────────

function captureTriggerFromCliSource(): string {
  const source = readFileSync(
    join(__dirname, '../../../../../cli/src/hooks/_session-work.mjs'),
    'utf8'
  );
  const start = source.indexOf('export const CAPTURE_TRIGGER =');
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(';', start);
  // The constant is written as adjacent quoted string literals. An edition
  // mark's comment is not part of what this tree ships, so it is dropped first.
  const shipped = source
    .slice(start, end)
    .replace(/\/\/\s*@(?:cloud|local)\b.*$/gm, '');
  const literals = [
    ...shipped.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g),
  ].map((m) => m[1] ?? m[2]);
  expect(literals.length).toBeGreaterThan(0);
  return literals.join('');
}

describe('the self-echo cut', () => {
  const CAPTURE_TRIGGER = captureTriggerFromCliSource();

  it('fires on the trigger the CLI actually ships, as raw text', () => {
    expect(isHarborEchoTurn({ text: CAPTURE_TRIGGER })).toBe(true);
  });

  it('fires on it after tokenization, which is all history keeps', () => {
    expect(isHarborEchoTurn({ tokens: defaultTokenize(CAPTURE_TRIGGER) })).toBe(
      true
    );
  });

  // The spelling production rows still carry, from before the trigger named
  // Harbor first. Both must stay recognised: history is re-run by this cut.
  it('also fires on the trigger spelling without the product name', () => {
    const older =
      'Capture pass: call harbor_record_learning for anything DURABLE + OURS + COSTLY this session settled (see <capture_bar>). Zero is the normal outcome; if nothing qualifies, just finish.';
    expect(isHarborEchoTurn({ text: older })).toBe(true);
    expect(isHarborEchoTurn({ tokens: defaultTokenize(older) })).toBe(true);
  });

  it('fires on the trigger as the pipeline tokenizes it', () => {
    // The exact `queryTokens` the pipeline writes for this turn, which
    // is what `unanswered-questions.service.ts` has to recognise.
    expect(
      isHarborEchoTurn({
        tokens: [
          'capture',
          'pass',
          'call',
          'harbor',
          'record',
          'learning',
          'durable',
          'costly',
          'session',
          'bar',
          'zero',
          'normal',
          'outcome',
          'nothing',
          'qualifies',
          'finish',
        ],
      })
    ).toBe(true);
  });

  it('suppresses the turn with its OWN reason, not the harness one', () => {
    expect(
      assessTurnGate({
        text: CAPTURE_TRIGGER,
        tokens: defaultTokenize(CAPTURE_TRIGGER),
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: true, reason: 'self-echo' });
  });

  // ── the control arm ────────────────────────────────────────────────────────

  it('leaves a person ASKING about the capture pass alone', () => {
    const asked =
      'why does the capture pass record nothing? it says call harbor_record_learning and then finishes';
    expect(isHarborEchoTurn({ text: asked })).toBe(false);
    expect(isHarborEchoTurn({ tokens: defaultTokenize(asked) })).toBe(false);
    expect(
      assessTurnGate({
        text: asked,
        tokens: defaultTokenize(asked),
        hasQuery: true,
      })
    ).toEqual({ suppressRanked: false, reason: null });
  });

  it('leaves a turn that merely starts with the word capture alone', () => {
    const asked =
      'capture the stderr from the deploy script and write it to a file';
    expect(isHarborEchoTurn({ text: asked })).toBe(false);
    expect(isHarborEchoTurn({ tokens: defaultTokenize(asked) })).toBe(false);
  });

  it('does not fire on an empty or absent turn', () => {
    expect(isHarborEchoTurn({})).toBe(false);
    expect(isHarborEchoTurn({ text: '', tokens: [] })).toBe(false);
  });
});
