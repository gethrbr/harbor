/** A bearer that failed verification. `bearer-verifier.ts` turns it into the SDK's 401. */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}
