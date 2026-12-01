import { RecommendationSourceType } from '@prisma/client';

import {
  askSessionId,
  isAskSession,
  isRulesImportSession,
  isSlackRememberSession,
  RULES_IMPORT_SESSION_PREFIX,
  rulesImportPath,
  slackRememberSessionId,
  sourceTypeForSession,
} from '@/services/capture-origin';
import { rulesImportSessionId } from '@/services/repo-rules-import.service';

describe('capture origin', () => {
  it('classifies a session it minted itself as ASK', () => {
    expect(sourceTypeForSession(askSessionId('conv_abc'))).toBe(
      RecommendationSourceType.ASK
    );
  });

  it('leaves a coding agent session as CHAT', () => {
    expect(
      sourceTypeForSession('chat_9f3c1a2e-4b5d-4e6f-8a9b-0c1d2e3f4a5b')
    ).toBe(RecommendationSourceType.CHAT);
    expect(isAskSession('chat_9f3c1a2e')).toBe(false);
  });

  it('treats an absent session as CHAT rather than throwing', () => {
    // A capture with no session behind it is not an Ask capture, and a
    // provenance lookup is never the thing that should fail a write.
    expect(sourceTypeForSession(null)).toBe(RecommendationSourceType.CHAT);
    expect(sourceTypeForSession(undefined)).toBe(RecommendationSourceType.CHAT);
  });
});

describe('rules-import origin', () => {
  // A real cuid, the shape `RepoBinding.id` mints.
  const BINDING = 'cmg7x1k2p0000abcd1234efgh';

  it('reads the path out of the minted shape', () => {
    expect(rulesImportPath(`rules-import:${BINDING}:CLAUDE.md#0`)).toBe(
      'CLAUDE.md'
    );
    expect(
      rulesImportPath(`rules-import:${BINDING}:packages/cli/AGENTS.md#7`)
    ).toBe('packages/cli/AGENTS.md');
  });

  it('keeps a path whole when it holds a `:` or a `#` of its own', () => {
    // Only the ends are ours: binding id up to the FIRST colon, section at the
    // LAST `#<digits>`. Everything between is the path, verbatim.
    expect(rulesImportPath(`rules-import:${BINDING}:docs/a:b.md#2`)).toBe(
      'docs/a:b.md'
    );
    expect(rulesImportPath(`rules-import:${BINDING}:docs/#1/CLAUDE.md#3`)).toBe(
      'docs/#1/CLAUDE.md'
    );
    expect(rulesImportPath(`rules-import:${BINDING}:CLAUDE.md#12#4`)).toBe(
      'CLAUDE.md#12'
    );
  });

  it('is null for every session that is not an import', () => {
    expect(rulesImportPath(askSessionId('conv_abc'))).toBeNull();
    expect(rulesImportPath('chat_9f3c1a2e')).toBeNull();
    expect(rulesImportPath(null)).toBeNull();
    expect(rulesImportPath(undefined)).toBeNull();
    expect(isRulesImportSession('chat_9f3c1a2e')).toBe(false);
    expect(isRulesImportSession(null)).toBe(false);
  });

  it('is null on a malformed import id rather than a half-parsed path', () => {
    // Rendered as "from <path>": a guess here is a wrong citation.
    expect(rulesImportPath('rules-import:')).toBeNull();
    expect(rulesImportPath(`rules-import:${BINDING}`)).toBeNull();
    expect(rulesImportPath(`rules-import::CLAUDE.md#0`)).toBeNull();
    expect(rulesImportPath(`rules-import:${BINDING}:CLAUDE.md`)).toBeNull();
    expect(rulesImportPath(`rules-import:${BINDING}:CLAUDE.md#`)).toBeNull();
    expect(rulesImportPath(`rules-import:${BINDING}:#0`)).toBeNull();
    // Still an import by prefix, so the metrics and push filters (which match
    // on the prefix) treat it as one even though it names no file.
    expect(isRulesImportSession(`rules-import:${BINDING}`)).toBe(true);
  });

  it('round-trips with the real minting side', () => {
    for (const path of ['CLAUDE.md', 'docs/a:b.md', 'docs/#1/AGENTS.md']) {
      const minted = rulesImportSessionId(BINDING, path, 5);
      expect(minted.startsWith(RULES_IMPORT_SESSION_PREFIX)).toBe(true);
      expect(isRulesImportSession(minted)).toBe(true);
      expect(rulesImportPath(minted)).toBe(path);
    }
  });

  it('leaves an import session CHAT', () => {
    // It has no provenance value of its own; the path above is how the queue
    // labels it. Pinned so a change here is a decision, not a side effect.
    expect(sourceTypeForSession(`rules-import:${BINDING}:CLAUDE.md#0`)).toBe(
      RecommendationSourceType.CHAT
    );
  });
});

/**
 * `/harbor remember` in Slack: a person typed it into
 * Slack, so /review must not read it as a coding agent's capture.
 */
describe('Slack remember origin', () => {
  it('labels a session it minted as SLACK', () => {
    const minted = slackRememberSessionId('T_ACME', 'U_DAN');
    expect(isSlackRememberSession(minted)).toBe(true);
    expect(sourceTypeForSession(minted)).toBe(RecommendationSourceType.SLACK);
  });

  it('is one session per Slack account, so Undo reaches every row it saved', () => {
    expect(slackRememberSessionId('T_ACME', 'U_DAN')).toBe(
      slackRememberSessionId('T_ACME', 'U_DAN')
    );
    expect(slackRememberSessionId('T_ACME', 'U_DAN')).not.toBe(
      slackRememberSessionId('T_OTHER', 'U_DAN')
    );
  });

  it('does not claim any other session', () => {
    expect(isSlackRememberSession('chat_conv_abc')).toBe(false);
    expect(isSlackRememberSession(null)).toBe(false);
  });
});
