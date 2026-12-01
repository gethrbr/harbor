/**
 * Which bearer gets forwarded to `/v1/mcp-proxy/*`. A named function, because
 * the order is the point. The request header names the workspace the token was
 * minted for, and the proxy reads identity from the token alone, so a header-
 * first order would keep serving the old workspace after a switch while every
 * log line looks right. `forwarded-bearer.test.ts` pins this function.
 */
export interface ForwardedBearerInput {
  /**
   * A bearer re-signed against the user's currently-selected workspace. Set
   * only when that differs from the minted one, which is why it can outrank the
   * header without affecting the ordinary path.
   */
  readonly effectiveToken: string | undefined;
  /** The caller's own bearer, off `Authorization`. The normal answer. */
  readonly headerToken: string | undefined;
  /** Dev only: the self-signed mint used when the request carried no header. */
  readonly devToken: string | undefined;
}

export function pickForwardedBearer(input: ForwardedBearerInput): string | undefined {
  return input.effectiveToken ?? input.headerToken ?? input.devToken;
}
