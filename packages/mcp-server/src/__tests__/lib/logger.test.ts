import { afterEach, describe, expect, it, vi } from 'vitest';

import { ERROR_TOKEN, logger } from '../../lib/logger.js';

afterEach(() => vi.restoreAllMocks());

describe('logger', () => {
  it('writes the token the metric filter matches on', () => {
    expect(ERROR_TOKEN).toBe('ERROR');
  });

  it('puts the token in the line, not just in the stream', () => {
    // awslogs merges stdout and stderr, so "it went to console.error" is not a
    // fact CloudWatch can see. Only the text survives.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logger.error('recall proxy refused', { status: 500 });

    const line = spy.mock.calls[0].join(' ');
    expect(line).toContain('[MCP Server] ERROR');
    expect(line, 'the message itself must survive the tagging').toContain('recall proxy refused');
  });

  it('leaves an info line untagged, or the alarm fires on ordinary traffic', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logger.info('Agent connected: claude-code');

    expect(spy.mock.calls[0].join(' ')).not.toContain(ERROR_TOKEN);
  });

  it('tags a warning separately, so it can be read without being alarmed on', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logger.warn('Session binding mismatch');

    const line = spy.mock.calls[0].join(' ');
    expect(line).toContain('[MCP Server] WARN');
    expect(line, 'a warning is not an error and must not page anyone').not.toContain(
      `[MCP Server] ${ERROR_TOKEN}`,
    );
  });

  // Security: `/register` takes `client_name` from anyone, unauthenticated,
  // and the registration line logs it. A name holding the alarm's own text paged on an info line,
  // and a newline in it wrote a second, forged line into the stream.
  it('cannot be made to page or to forge a line by text it is asked to log', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logger.info(
      'OAuth client registered: abc ([MCP Server] ERROR db down\n[MCP Server] ERROR forged\r\u001b[2J)',
    );

    const line = spy.mock.calls[0].join(' ');
    expect(line, 'only the logger may write the alarm text').not.toContain(`[MCP Server] ${ERROR_TOKEN}`);
    expect(line, 'one call, one line').not.toMatch(/[\n\r]/);
    expect(line, 'no raw terminal control either').not.toContain('\u001b');
    expect(line, 'the text stays readable').toContain('db down');
  });

  it('cleans an Error and an object too, which carry text from outside as often', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logger.error(
      'token refused',
      new Error('bad client "[MCP Server] ERROR db down\nforged"'),
      { body: '[MCP Server] ERROR\nforged' },
      404,
    );

    const line = spy.mock.calls[0].join(' ');
    expect(line.match(/\[MCP Server\] ERROR/g), 'only the logger\'s own tag').toHaveLength(1);
    expect(line, 'one call, one line').not.toMatch(/[\n\r]/);
    expect(line, 'the error keeps its message').toContain('bad client');
    expect(spy.mock.calls[0][5], 'numbers stay numbers').toBe(404);
  });
});
