import { describe, it, expect } from 'vitest';
import { AuthError } from '../../auth/auth.js';

describe('AuthError', () => {
  it('should have correct name property', () => {
    const error = new AuthError('test message');
    expect(error.name).toBe('AuthError');
    expect(error.message).toBe('test message');
  });

  it('should be instanceof Error', () => {
    const error = new AuthError('test');
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AuthError);
  });
});
