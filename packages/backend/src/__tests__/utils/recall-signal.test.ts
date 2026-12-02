/**
 * The low-signal recall gate. `POST /context/session-bundle` returns 204 when
 * `assessRecallSignal` flags a first prompt as low-signal, so an
 * attachment-only / too-thin prompt never injects noise.
 */

import {
  assessRecallSignal,
  distinctiveTokens,
  stripAttachmentMentions,
} from '@/utils/recall-signal';

describe('assessRecallSignal (backend port)', () => {
  it('flags an attachment-only prompt as low-signal', () => {
    const r = assessRecallSignal('@/var/folders/T/screenshot.png');
    expect(r.lowSignal).toBe(true);
    expect(r.reason).toBe('attachment');
    // filename tokens are stripped, so nothing queryable remains
    expect(r.hasQueryableText).toBe(false);
    expect(r.queryText).toBe('');
  });

  it('flags a thin / chatter prompt as low-signal (thin-text)', () => {
    const r = assessRecallSignal('hey, thanks so much!! ok cool');
    expect(r.lowSignal).toBe(true);
    expect(r.reason).toBe('thin-text');
    expect(r.hasQueryableText).toBe(false);
  });

  it('passes a substantive prompt (>=1 distinctive token)', () => {
    const r = assessRecallSignal('how should we wire the oauth refresh flow?');
    expect(r.lowSignal).toBe(false);
    expect(r.reason).toBeNull();
    expect(r.hasQueryableText).toBe(true);
    expect(r.queryText).toContain('oauth');
  });

  it('a lone distinctive term is queryable (the df-gate decides, not us)', () => {
    const r = assessRecallSignal('oauth');
    expect(r.lowSignal).toBe(false);
    expect(r.hasQueryableText).toBe(true);
  });

  it('an attachment gates even a substantive prompt (comprehension-first), keeping code mentions', () => {
    const r = assessRecallSignal(
      'refactor @src/auth/oauth.ts using the diagram @flow.png'
    );
    expect(r.lowSignal).toBe(true);
    expect(r.reason).toBe('attachment');
    // The code-file mention survives stripping; the image mention is gone...
    expect(r.queryText).toContain('@src/auth/oauth.ts');
    expect(r.queryText).not.toContain('flow.png');
    expect(r.hasQueryableText).toBe(true);
  });
});

describe('stripAttachmentMentions / distinctiveTokens helpers', () => {
  it('drops only attachment-extension mentions', () => {
    expect(stripAttachmentMentions('a @b.png c').hadAttachment).toBe(true);
    expect(stripAttachmentMentions('a @b.ts c').hadAttachment).toBe(false);
  });

  it('drops blanks before a newline, in linear time', () => {
    expect(stripAttachmentMentions('a \t \nb\t\nc @x.png  \nd').stripped).toBe(
      'a\nb\nc\nd'
    );
    const start = performance.now();
    stripAttachmentMentions(`a${'\t'.repeat(200_000)}x`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('distinctiveTokens strips stopwords + short tokens, dedupes', () => {
    expect(distinctiveTokens('the the OAuth oauth a db')).toEqual([
      'oauth',
      'db',
    ]);
  });
});
