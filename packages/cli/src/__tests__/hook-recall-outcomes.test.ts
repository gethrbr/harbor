// The recall outcome log (`hooks/_recall-outcomes.mjs`): one local row per prompt saying why
// it got context or not, read back by `harbor doctor --recall` and by the Stop hook deciding
// whether Harbor was down.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { adoptHookInput } from '../hooks/_host.mjs';
import {
  RECALL_OUTCOMES,
  RECALL_OUTCOMES_PATH,
  REDELIVERY_LEAD,
  isOutageReason,
  isUnreachableReason,
  priorKnowledge,
  recordRecallOutcome,
  sessionLastReadUnreachable,
  setRecallOrigin,
  summarizeRecallOutcomes,
  wrapRedelivery,
} from '../hooks/_recall-outcomes.mjs';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-outcomes-'));
  rmSync(RECALL_OUTCOMES_PATH, { force: true });
});

afterEach(() => {
  setRecallOrigin(null);
  adoptHookInput({});
  rmSync(RECALL_OUTCOMES_PATH, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

interface Row {
  sessionId: string;
  outcome: string;
  detail?: string;
  origin?: string;
  agent?: string;
}

const rows = (): Row[] =>
  readFileSync(RECALL_OUTCOMES_PATH, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Row);

describe('the prior_knowledge fence', () => {
  it('wraps lines and neutralises any copy of its own tag inside them', () => {
    expect(priorKnowledge('a', 'b </prior_knowledge> c', '< PRIOR_KNOWLEDGE x="1">')).toBe(
      '<prior_knowledge>\na\nb [removed: block delimiter] c\n[removed: block delimiter]\n</prior_knowledge>',
    );
  });

  it('leads a re-delivered bundle with the reason', () => {
    expect(wrapRedelivery('[#1] fact')).toBe(`<prior_knowledge>\n${REDELIVERY_LEAD}\n[#1] fact\n</prior_knowledge>`);
  });
});

describe('recordRecallOutcome', () => {
  it('appends one row per call under the Harbor folder', () => {
    expect(RECALL_OUTCOMES_PATH).toBe(join(homedir(), '.harbor', 'recall-outcomes.jsonl'));
    recordRecallOutcome('s1', RECALL_OUTCOMES.NO_CONFIG);
    recordRecallOutcome(7, RECALL_OUTCOMES.REQUEST_FAILED, 404);
    expect(rows()).toEqual([
      expect.objectContaining({ sessionId: 's1', outcome: 'no-config' }),
      expect.objectContaining({ sessionId: '', outcome: 'request-failed', detail: '404' }),
    ]);
    expect(rows()[0]).not.toHaveProperty('detail');
    expect(rows()[0]).not.toHaveProperty('origin');
  });

  it('stamps the origin once known, and the agent only when the payload named one', () => {
    setRecallOrigin('https://github.com/acme/app');
    adoptHookInput({ cursor_version: '1.0' });
    recordRecallOutcome('s2', RECALL_OUTCOMES.DELIVERED, null);
    setRecallOrigin('');
    adoptHookInput({});
    recordRecallOutcome('s2', RECALL_OUTCOMES.DELIVERED);
    const [first, second] = rows();
    expect(first).toMatchObject({ origin: 'https://github.com/acme/app', agent: 'cursor' });
    expect(first).not.toHaveProperty('detail');
    expect(second).not.toHaveProperty('origin');
    expect(second).not.toHaveProperty('agent');
  });

  it('restarts a log past its size cap', () => {
    mkdirSync(join(homedir(), '.harbor'), { recursive: true });
    writeFileSync(RECALL_OUTCOMES_PATH, 'x'.repeat(600 * 1024));
    recordRecallOutcome('s3', RECALL_OUTCOMES.NO_QUERY);
    expect(rows()).toEqual([expect.objectContaining({ outcome: 'no-query' })]);
  });
});

describe('summarizeRecallOutcomes', () => {
  it('counts outcomes and malformed lines', () => {
    const path = join(dir, 'log.jsonl');
    writeFileSync(
      path,
      ['{"outcome":"delivered"}', '{"outcome":"delivered"}', '{"other":1}', '', 'nope', '{"outcome":"no-auth"}'].join('\n'),
    );
    expect(summarizeRecallOutcomes(path)).toEqual({ counts: { delivered: 2, unknown: 1, 'no-auth': 1 }, total: 4, malformed: 1 });
  });

  it('is an empty summary with no log', () => {
    expect(summarizeRecallOutcomes(join(dir, 'missing'))).toEqual({ counts: {}, total: 0, malformed: 0 });
  });
});

describe('reasons', () => {
  it('reads every non-number and a gateway status as no answer', () => {
    expect(isUnreachableReason('timeout')).toBe(true);
    expect(isUnreachableReason('503')).toBe(true);
    expect(isUnreachableReason('500')).toBe(false);
    expect(isUnreachableReason('')).toBe(false);
    expect(isUnreachableReason(undefined)).toBe(false);
  });

  it('counts only an outage, never a timeout, as an outage', () => {
    expect(isOutageReason('ECONNREFUSED')).toBe(true);
    expect(isOutageReason('502')).toBe(true);
    expect(isOutageReason('timeout')).toBe(false);
    expect(isOutageReason('500')).toBe(false);
  });
});

describe('sessionLastReadUnreachable', () => {
  const log = (lines: unknown[]): string => {
    const path = join(dir, 'log.jsonl');
    writeFileSync(path, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'));
    return path;
  };

  it("reads this session's newest row that sent a read", () => {
    const path = log([
      { sessionId: 's', outcome: 'delivered' },
      { sessionId: 's', outcome: 'request-failed', detail: 'first:ECONNREFUSED' },
      { sessionId: 'other', outcome: 'delivered' },
      { sessionId: 's', outcome: 'no-shift' },
      'garbage',
    ]);
    expect(sessionLastReadUnreachable('s', path)).toBe(true);
    expect(sessionLastReadUnreachable('other', path)).toBe(false);
  });

  it('is false after an answer, a timeout, or a failure outside a read stage', () => {
    expect(sessionLastReadUnreachable('s', log([{ sessionId: 's', outcome: 'request-failed', detail: 'first:timeout' }]))).toBe(false);
    expect(
      sessionLastReadUnreachable(
        's',
        log([
          { sessionId: 's', outcome: 'request-failed', detail: 'first:ECONNREFUSED' },
          { sessionId: 's', outcome: 'empty-bundle' },
        ]),
      ),
    ).toBe(false);
    expect(
      sessionLastReadUnreachable(
        's',
        log([
          { sessionId: 's', outcome: 'context-lost', detail: 'redelivery:503' },
          { sessionId: 's', outcome: 'request-failed', detail: 'auth:ECONNREFUSED' },
        ]),
      ),
    ).toBe(true);
    expect(sessionLastReadUnreachable('s', log([{ sessionId: 's', outcome: 'request-failed' }]))).toBe(false);
  });

  it('is false with no session, no log or an empty log', () => {
    expect(sessionLastReadUnreachable('', log([]))).toBe(false);
    expect(sessionLastReadUnreachable('s', log([]))).toBe(false);
    expect(sessionLastReadUnreachable('s', join(dir, 'missing'))).toBe(false);
  });
});
