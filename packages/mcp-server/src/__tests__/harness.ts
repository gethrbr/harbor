import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpServer } from '../server.js';
import type { AgentContext } from '../types/index.js';

// ---------------------------------------------------------------------------
// Protocol client
// ---------------------------------------------------------------------------

export interface TestClient {
  client: Client;
  server: McpServer;
  close: () => Promise<void>;
}

export async function connectTestClient(ctx: AgentContext): Promise<TestClient> {
  const server = createMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'harness-test-client', version: '0.0.0' },
    { capabilities: {} },
  );

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return {
    client,
    server,
    close: async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}

/** The shape every tool in this package returns. */
export interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

/** Join a tool result's text content. Throws if the result has none. */
export function textOf(result: unknown): string {
  const typed = result as ToolCallResult;
  if (!typed?.content) throw new Error('Tool result carried no content array');
  return typed.content
    .map((part) => part.text ?? '')
    .join('\n');
}

/** Did the tool report an error? `isError` is absent (not `false`) on success. */
export function isError(result: unknown): boolean {
  return (result as ToolCallResult).isError === true;
}

// ---------------------------------------------------------------------------
// Scriptable fetch
// ---------------------------------------------------------------------------

/** One scripted backend reply. `reject` wins over the rest (backend down). */
export interface MockResponseSpec {
  status?: number;
  statusText?: string;
  /** Serialized to the body. Mutually exclusive with `text`. */
  json?: unknown;
  /** Raw body, for the "backend returned HTML" / unparseable-JSON paths. */
  text?: string;
  /** Make the `fetch` promise reject, as a dead backend does. */
  reject?: Error;
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Parsed JSON body when the body was JSON, else the raw string, else undefined. */
  body: unknown;
  rawBody: string | undefined;
}

export type Responder =
  | MockResponseSpec
  | MockResponseSpec[]
  | ((url: string, init: RequestInit | undefined) => MockResponseSpec);

export interface MockFetch {
  /** Every call, in order. */
  readonly calls: RecordedCall[];
  /** Calls whose URL contains `fragment`. */
  callsTo(fragment: string): RecordedCall[];
  /** The single call whose URL contains `fragment`. Throws unless there is exactly one. */
  callTo(fragment: string): RecordedCall;
  restore(): void;
}

function buildResponse(spec: MockResponseSpec): Response {
  const status = spec.status ?? 200;
  const body = spec.text ?? (spec.json === undefined ? '' : JSON.stringify(spec.json));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: spec.statusText ?? '',
    text: () => Promise.resolve(body),
    json: () => Promise.resolve(JSON.parse(body) as unknown),
  } as Response;
}

function headersToRecord(init: RequestInit | undefined): Record<string, string> {
  const raw = init?.headers;
  if (!raw) return {};
  if (raw instanceof Headers) return Object.fromEntries(raw.entries());
  if (Array.isArray(raw)) return Object.fromEntries(raw);
  return { ...(raw as Record<string, string>) };
}

/**
 * Install a scripted `globalThis.fetch`.
 *
 * - a single spec → every call gets it
 * - an array → consumed in order; the last one repeats once exhausted
 * - a function → per-call decision from the URL
 */
export function mockFetch(responder: Responder): MockFetch {
  const original = globalThis.fetch;
  const calls: RecordedCall[] = [];
  let index = 0;

  const pick = (url: string, init: RequestInit | undefined): MockResponseSpec => {
    if (typeof responder === 'function') return responder(url, init);
    if (Array.isArray(responder)) {
      if (responder.length === 0) return {};
      const spec = responder[Math.min(index, responder.length - 1)];
      index += 1;
      return spec;
    }
    return responder;
  };

  const impl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    let parsed: unknown = rawBody;
    if (rawBody !== undefined) {
      try {
        parsed = JSON.parse(rawBody) as unknown;
      } catch {
        parsed = rawBody;
      }
    }
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: headersToRecord(init),
      body: parsed,
      rawBody,
    });

    const spec = pick(url, init);
    if (spec.reject) return Promise.reject(spec.reject);
    return Promise.resolve(buildResponse(spec));
  };

  globalThis.fetch = impl as typeof globalThis.fetch;

  return {
    calls,
    callsTo: (fragment) => calls.filter((c) => c.url.includes(fragment)),
    callTo: (fragment) => {
      const hits = calls.filter((c) => c.url.includes(fragment));
      if (hits.length !== 1) {
        throw new Error(
          `Expected exactly 1 call matching "${fragment}", got ${hits.length}: ` +
            calls.map((c) => c.url).join(', '),
        );
      }
      return hits[0];
    },
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

// ---------------------------------------------------------------------------
// Env scoping
// ---------------------------------------------------------------------------

/**
 * Apply env vars and return the undo. `undefined` deletes the key, which is the
 * case the tests actually need (`MCP_SECRET` unset is a distinct code path from
 * `MCP_SECRET=''`).
 */
export function setEnv(vars: Record<string, string | undefined>): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** The env every proxying tool needs to reach a (mocked) backend. */
export const PROXY_ENV = {
  API_URL: 'http://backend.test',
  MCP_SECRET: 'test-mcp-secret',
} as const;
