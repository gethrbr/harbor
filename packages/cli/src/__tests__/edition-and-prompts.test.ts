// Two small seams the commands lean on: the free edition's refusals of the
// init modes it does not have (edition.ts), and the yes/no questions every
// confirm step asks (console-prompt.ts).

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  askNoByDefault,
  askYes,
  askYesByDefault,
  confirmed,
  ConfirmNeededError,
  readNoByDefault,
  readYesByDefault,
} from '../console-prompt.js';
import { runHostedInit } from '../edition.js';
import type { InitCommandOptions } from '../edition-types.js';

/** A terminal that types `typed` (a whole line, or nothing and then closes). */
function terminal(typed: string | null): { input: PassThrough; output: PassThrough; terminal: boolean } {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  if (typed === null) input.end();
  else input.end(`${typed}\n`);
  return { input, output, terminal: false };
}

/** An `ask` that answers from a list, and records the prompts it was shown. */
function answers(...said: Array<string | null>): { ask: (prompt: string) => Promise<string | null>; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    ask: async (prompt) => {
      prompts.push(prompt);
      return said.shift() ?? null;
    },
  };
}

describe('yes/no questions', () => {
  it('askYes is yes only for y or yes, and no when the input closes', async () => {
    expect(await askYes('Go?', terminal('YES'))).toBe(true);
    expect(await askYes('Go?', terminal(' y '))).toBe(true);
    expect(await askYes('Go?', terminal(''))).toBe(false);
    expect(await askYes('Go?', terminal('sure'))).toBe(false);
    expect(await askYes('Go?', terminal(null))).toBe(false);
  });

  it('confirmed: --yes goes ahead, a terminal is asked, no terminal stops with the line to run', async () => {
    expect(await confirmed({ yes: true, interactive: false }, 'Delete?', 'harbor x')).toBe(true);
    expect(await confirmed({ yes: false, interactive: true, io: terminal('y') }, 'Delete?', 'harbor x')).toBe(true);
    const stop = await confirmed({ yes: false, interactive: false }, 'Delete?', 'harbor spaces delete Shop').catch((err: unknown) => err);
    expect(stop).toBeInstanceOf(ConfirmNeededError);
    expect((stop as Error).message).toBe(
      'This cannot be undone, and there is no terminal to ask in. To go ahead anyway: harbor spaces delete Shop --yes'
    );
  });

  it('reads [Y/n] and [y/N] answers, Enter going each one\'s own way', () => {
    expect(readYesByDefault('')).toBe(true);
    expect(readYesByDefault(' No ')).toBe(false);
    expect(readYesByDefault('ʋ')).toBeNull();
    expect(readNoByDefault('')).toBe(false);
    expect(readNoByDefault('Yes')).toBe(true);
    expect(readNoByDefault('ט')).toBeNull();
  });

  it('asks again after a stray key, never reading it as an answer', async () => {
    const yes = answers('ʋ', '');
    expect(await askYesByDefault(yes.ask, 'Set up? [Y/n] ')).toBe(true);
    expect(yes.prompts).toEqual(['Set up? [Y/n] ', 'Please type y or n (Enter is yes). [Y/n] ']);

    const no = answers('x', 'n');
    expect(await askNoByDefault(no.ask, 'Send? [y/N] ')).toBe(false);
    expect(no.prompts[1]).toBe('Please type y or n (Enter is no). [y/N] ');
  });

  it('says nobody answered when the input closes', async () => {
    expect(await askYesByDefault(answers(null).ask, 'q')).toBeNull();
    expect(await askNoByDefault(answers(null).ask, 'q')).toBeNull();
  });
});

describe('runHostedInit in the free edition', () => {
  let home: string;
  let out: string;
  let err: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-edition-'));
    process.env['HARBOR_HOME'] = home;
    out = '';
    err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      err += String(chunk);
      return true;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env['HARBOR_HOME'];
    await rm(home, { recursive: true, force: true });
  });

  const init = (flags: InitCommandOptions['flags']): Promise<number | null> =>
    runHostedInit({
      cwd: home,
      flags,
      output: () => undefined,
      endpoints: { apiUrl: 'http://127.0.0.1:4240/v1', mcpUrl: 'http://127.0.0.1:4240/mcp', webUrl: 'http://127.0.0.1:4240' },
      local: true,
    });

  it('lets --headless go with one line and exit 0, so a cloud session still starts', async () => {
    expect(await init({ headless: true })).toBe(0);
    expect(out).toBe('harbor init --headless is not part of this CLI. Nothing changed, the session goes on without Harbor.\n');
  });

  it('refuses the cloud-only modes with exit 2 and the command to run instead', async () => {
    expect(await init({ plugin: true })).toBe(2);
    expect(err).toBe('harbor init --plugin is not part of this CLI. It sets up the Harbor app on this machine: harbor local.\n');
  });

  it('hands over to the local init on a new machine or one signed in to this machine', async () => {
    expect(await init({})).toBeNull();
    await writeFile(join(home, 'auth.json'), JSON.stringify({ runnerToken: 't', workspaceId: 'w', apiUrl: 'http://localhost:4240/v1' }));
    expect(await init({})).toBeNull();
    expect(err).toBe('');
  });

  it('changes nothing on a machine signed in to a server elsewhere, and says how to move it', async () => {
    await writeFile(join(home, 'auth.json'), JSON.stringify({ runnerToken: 't', workspaceId: 'w', apiUrl: 'https://api.example.com/v1' }));
    expect(await init({})).toBe(2);
    expect(err.split('\n')[0]).toBe(
      'harbor: this machine is signed in to api.example.com, not to a Harbor app on this machine. Nothing changed.'
    );
    expect(err).toContain('harbor uninstall, then harbor local');
  });

  it('names a saved server that is not a URL as it is', async () => {
    await writeFile(join(home, 'auth.json'), JSON.stringify({ runnerToken: 't', workspaceId: 'w', apiUrl: 'not a url' }));
    expect(await init({})).toBe(2);
    expect(err).toContain('signed in to not a url,');
  });
});
