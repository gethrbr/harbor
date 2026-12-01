import type { Request } from 'express';

/** Who a request is signed in as, set by whichever sign-in ran. */
interface SignedInUser {
  id: string;
  email?: string;
  name?: string;
}

/**
 * A request after sign-in. The core sets `user` on a runner token or a local
 * session.
 */
export interface SignedInRequest extends Request {
  user?: SignedInUser;
}
