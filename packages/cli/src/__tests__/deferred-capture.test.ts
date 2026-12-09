import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-deferred-capture-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  // The hook modules read HARBOR_HOME when they load.
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

interface DeferredCapture {
  renderDeferredCapture: (reason: string) => string;
  deferCaptureAsk: (sessionId: string, reason: string) => void;
  takeDeferredCaptureAsk: (sessionId: string) => string | null;
}

async function load(): Promise<DeferredCapture> {
  // @ts-expect-error a plain `.mjs` hook module with no types.
  return (await import('../../hooks/_deferred-capture.mjs')) as DeferredCapture;
}

async function trigger(): Promise<string> {
  // @ts-expect-error as above.
  const { CAPTURE_TRIGGER } = (await import('../../hooks/_session-work.mjs')) as { CAPTURE_TRIGGER: string };
  return CAPTURE_TRIGGER;
}

describe('the capture ask carried to the next prompt (Gemini CLI)', () => {
  it('keeps the opening words the pass is found by, and asks for the answer, not Done.', async () => {
    const { renderDeferredCapture } = await load();
    const text = renderDeferredCapture(await trigger());
    expect(text).toMatch(/^Harbor capture pass: call harbor_record_learning/);
    expect(text).not.toContain('Reply only');
    expect(text).toContain('do it first, then answer the message as usual');
  });

  it('keeps the hints a pass carries', async () => {
    const { renderDeferredCapture } = await load();
    const reason = 'Harbor capture pass: call harbor_record_learning per <capture_bar>. Worth a look: you said "use pnpm". Reply only Done., or Harbor: saved "<title>".';
    expect(renderDeferredCapture(reason)).toContain('Worth a look: you said "use pnpm".');
  });

  it('is handed over once, then is gone', async () => {
    const { deferCaptureAsk, takeDeferredCaptureAsk } = await load();
    deferCaptureAsk('s-1', await trigger());
    expect(takeDeferredCaptureAsk('s-1')).toMatch(/^Harbor capture pass/);
    expect(takeDeferredCaptureAsk('s-1')).toBeNull();
  });

  it('belongs to its own session', async () => {
    const { deferCaptureAsk, takeDeferredCaptureAsk } = await load();
    deferCaptureAsk('s-1', await trigger());
    expect(takeDeferredCaptureAsk('s-2')).toBeNull();
    expect(takeDeferredCaptureAsk('s-1')).not.toBeNull();
  });

  it('saves nothing for an empty reason', async () => {
    const { deferCaptureAsk, takeDeferredCaptureAsk } = await load();
    deferCaptureAsk('s-1', '  ');
    expect(takeDeferredCaptureAsk('s-1')).toBeNull();
  });
});
