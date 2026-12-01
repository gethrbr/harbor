// A failure a command carries on past says nothing, unless the person asked with --debug.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { debugNote } from '../debug-note.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('debugNote', () => {
  it('is silent without --debug', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    debugNote("this machine's report", new Error('ECONNREFUSED'), ['node', 'harbor', 'init']);
    expect(write).not.toHaveBeenCalled();
  });

  it('names what was skipped and why with --debug', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    debugNote("this machine's report", new Error('ECONNREFUSED'), ['node', 'harbor', 'init', '--debug']);
    expect(write).toHaveBeenCalledWith("harbor (debug): this machine's report skipped: ECONNREFUSED\n");
  });
});
