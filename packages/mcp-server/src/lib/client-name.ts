// The MCP client's self-reported name, off the `initialize` params: the only
// place a client says what it is, so results can be split by client.
//
// Read from the raw JSON-RPC body, since the SDK does not expose `clientInfo`
// on the transport. A batch array, a missing `params` or another message all
// give undefined. Sanitized here, because it becomes an HTTP header
// (`x-mcp-client`), a metric label and a database column. The client chose it,
// so it is a label, never an authorization input.

const CLIENT_NAME_MAX = 64;

/** Header-safe, label-safe subset. Anything else is dropped, not escaped. */
const UNSAFE_CHARS = /[^A-Za-z0-9_. -]/g;

export function extractClientName(body: unknown): string | undefined {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const rpc = message as { method?: unknown; params?: unknown };
    if (rpc.method !== 'initialize') continue;
    const params = rpc.params as { clientInfo?: { name?: unknown } } | undefined;
    const name = params?.clientInfo?.name;
    if (typeof name !== 'string') continue;
    const sanitized = name.replace(UNSAFE_CHARS, '').trim().slice(0, CLIENT_NAME_MAX);
    return sanitized.length > 0 ? sanitized : undefined;
  }
  return undefined;
}
