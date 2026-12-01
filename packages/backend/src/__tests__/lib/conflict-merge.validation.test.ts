import {
  MAX_LEARNING_BODY_CHARS,
  MIN_LEARNING_BODY_CHARS,
} from '@/lib/constants/learning-body';
import { resolveConflictSchema } from '@/lib/validations/conflict.validation';

describe('resolveConflictSchema', () => {
  it('accepts the three keep arms with no body', () => {
    for (const action of [
      'KEEP_CHALLENGER',
      'KEEP_INCUMBENT',
      'KEEP_BOTH',
    ] as const) {
      expect(resolveConflictSchema.safeParse({ action }).success).toBe(true);
    }
  });

  it('accepts MERGE with a body, trimmed', () => {
    const parsed = resolveConflictSchema.safeParse({
      action: 'MERGE',
      mergedBody: '  Gates fail CLOSED.  ',
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.mergedBody).toBe('Gates fail CLOSED.');
  });

  it('rejects MERGE with no body', () => {
    const parsed = resolveConflictSchema.safeParse({ action: 'MERGE' });
    expect(parsed.success).toBe(false);
    expect(parsed.success === false && parsed.error.issues[0].message).toMatch(
      /required to merge/i
    );
  });

  it('rejects MERGE with a whitespace-only body', () => {
    expect(
      resolveConflictSchema.safeParse({ action: 'MERGE', mergedBody: '    ' })
        .success
    ).toBe(false);
  });

  it('rejects a body on a keep arm rather than ignoring it', () => {
    const parsed = resolveConflictSchema.safeParse({
      action: 'KEEP_CHALLENGER',
      mergedBody: 'Gates fail CLOSED.',
    });
    expect(parsed.success).toBe(false);
    expect(parsed.success === false && parsed.error.issues[0].message).toMatch(
      /only valid with action MERGE/i
    );
  });

  it('holds the same body floor and ceiling as every other write path', () => {
    expect(
      resolveConflictSchema.safeParse({
        action: 'MERGE',
        mergedBody: 'x'.repeat(MIN_LEARNING_BODY_CHARS - 1),
      }).success
    ).toBe(false);
    expect(
      resolveConflictSchema.safeParse({
        action: 'MERGE',
        mergedBody: 'x'.repeat(MAX_LEARNING_BODY_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      resolveConflictSchema.safeParse({
        action: 'MERGE',
        mergedBody: 'x'.repeat(MAX_LEARNING_BODY_CHARS),
      }).success
    ).toBe(true);
  });

  it('still rejects an unknown action', () => {
    expect(
      resolveConflictSchema.safeParse({ action: 'DELETE_BOTH' }).success
    ).toBe(false);
  });
});
