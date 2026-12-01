import TransportStream from 'winston-transport';

import logger from '@/lib/utils/logger';

const ANTHROPIC_KEY = 'sk-ant-api03-abcDEF1234567890zzzzzzzz';
const GITHUB_PAT = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

class MemoryTransport extends TransportStream {
  public lines: string[] = [];

  log(info: unknown, callback: () => void) {
    // winston attaches the rendered output under Symbol.for('message')
    const rendered = (info as Record<symbol, unknown>)[Symbol.for('message')];
    this.lines.push(String(rendered ?? JSON.stringify(info)));
    callback();
  }
}

let memory: MemoryTransport;

beforeAll(() => {
  memory = new MemoryTransport({ level: 'silly' });
  logger.add(memory);
});

afterAll(() => {
  logger.remove(memory);
});

beforeEach(() => {
  memory.lines = [];
});

describe('logger boundary redaction', () => {
  it('redacts an Anthropic key embedded in info.message', () => {
    logger.error(`Anthropic SDK threw: ${ANTHROPIC_KEY} unauthorized`);
    const out = memory.lines.join('\n');
    expect(out).not.toContain(ANTHROPIC_KEY);
    expect(out).toContain('[REDACTED]');
  });

  it('redacts a GitHub PAT embedded in info.message', () => {
    logger.error(`git push failed with token ${GITHUB_PAT}`);
    const out = memory.lines.join('\n');
    expect(out).not.toContain(GITHUB_PAT);
  });

  it('redacts a Bearer header echoed inside a string-valued meta field', () => {
    logger.error('request failed', {
      headers: `Authorization: Bearer ${ANTHROPIC_KEY}`,
    });
    const out = memory.lines.join('\n');
    expect(out).not.toContain(ANTHROPIC_KEY);
  });

  it('preserves benign prose in info.message (no false positives)', () => {
    logger.info('request handled successfully for user 42');
    const out = memory.lines.join('\n');
    expect(out).toContain('request handled successfully for user 42');
    expect(out).not.toContain('[REDACTED]');
  });

  it('redacts sensitive-key meta fields by name (existing behavior preserved)', () => {
    logger.info('configured', {
      password: 'plain-text-pw',
      api_key: 'xxxxxxxxxxxxxxxx',
    });
    const out = memory.lines.join('\n');
    expect(out).not.toContain('plain-text-pw');
    expect(out).not.toContain('xxxxxxxxxxxxxxxx');
  });
});
