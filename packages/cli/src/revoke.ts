// Cancel this machine's credentials on the server, before they are deleted here.
//
// `harbor logout` and `harbor uninstall` ask Harbor to cancel each credential
// first, then delete locally either way. A copy of `auth.json` or of an agent's
// MCP key (a dotfile backup, a synced config) would otherwise stay valid.
//
// Each MCP key cancels itself (`DELETE /mcp-proxy/setup/token`) rather than by id
// with the sign-in, which usually expires long before the keys do.
//
// Best effort: nothing here may stop the local deletion, and a credential that
// could not be cancelled is reported with the date it stops working.
// A `Revocation` names the credential and never carries it: `--json` prints these.
import { ApiError, revokeMcpKey, revokeRunnerToken, type McpKeyRevocation } from './api.js';
import { jwtExpiry, readAuth } from './auth/store.js';
import { UNREACHED_HEAD } from './edition-words.js';
import { resolveEndpoints } from './endpoints.js';
import * as claude from './providers/claude.js';
import * as codex from './providers/codex.js';
import * as copilot from './providers/copilot.js';
import * as cursor from './providers/cursor.js';
import * as gemini from './providers/gemini.js';
import type { AgentId } from './providers/detect.js';
import { AGENT_LABEL } from './providers/surfaces.js';

export type RevokeOutcome =
  /** The server cancelled it. */
  | 'revoked'
  /** The server already treated it as dead: expired or revoked. */
  | 'already-gone'
  /**
   * The server answered and did not cancel it: one it has no record of. It still works until it expires.
   */
  | 'kept'
  /** No answer, or one we cannot read. It still works until it expires. */
  | 'not-reached';

export interface Revocation {
  /** `sign-in` is `auth.json`'s runner token; the rest are agents' MCP keys. */
  readonly credential: 'sign-in' | AgentId;
  readonly outcome: RevokeOutcome;
  /** When a credential we could not cancel stops working on its own. ISO date. */
  readonly expiresOn: string | null;
  /** Why it was not reached or not cancelled. Null otherwise. */
  readonly detail: string | null;
}

export interface RevokeOptions {
  /** Test seam for `~`, as in `UninstallOptions`. */
  readonly home?: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Ask Harbor to cancel every credential on this machine, all at once.
 *
 * The server is the one `auth.json` names, because a stored credential only
 * ever goes back to the API it was minted against (`endpoints.ts`). With no
 * `auth.json` the keys go to production Harbor, never to an env-supplied URL.
 */
export async function revokeOnServer(opts: RevokeOptions = {}): Promise<Revocation[]> {
  const auth = await readAuth();
  const apiUrl = auth?.apiUrl ?? resolveEndpoints({}).apiUrl;

  const attempts: Promise<Revocation>[] = [];
  if (auth) {
    attempts.push(
      attempt('sign-in', auth.runnerToken, async () => {
        await revokeRunnerToken(apiUrl, auth.runnerToken, opts.fetchImpl);
        return { revoked: true, reason: null };
      })
    );
  }
  for (const { agent, key } of await installedKeys(opts.home)) {
    attempts.push(attempt(agent, key, () => revokeMcpKey(apiUrl, key, opts.fetchImpl)));
  }
  return Promise.all(attempts);
}

/**
 * Why the server kept a key working, in the person's words.
 *
 * Only `already-revoked` means dead; any other reason, an unknown one included,
 * means the key still works.
 */
const KEPT_BECAUSE: Readonly<Record<string, string>> = {
  untracked: 'Harbor has no record of it to cancel',
};

async function attempt(
  credential: Revocation['credential'],
  token: string,
  revoke: () => Promise<McpKeyRevocation>
): Promise<Revocation> {
  try {
    const answer = await revoke();
    if (answer.revoked || answer.reason === 'already-revoked') {
      const outcome = answer.revoked ? 'revoked' : 'already-gone';
      return { credential, outcome, expiresOn: null, detail: null };
    }
    const why = answer.reason === null ? undefined : KEPT_BECAUSE[answer.reason];
    return {
      credential,
      outcome: 'kept',
      expiresOn: jwtExpiry(token)?.toISOString().slice(0, 10) ?? null,
      detail: why ?? 'Harbor did not say it cancelled it',
    };
  } catch (err) {
    // A 401 means the server already rejects the credential, which is the state
    // we were asking for.
    if (err instanceof ApiError && err.kind === 'unauthorized') {
      return { credential, outcome: 'already-gone', expiresOn: null, detail: null };
    }
    return {
      credential,
      outcome: 'not-reached',
      expiresOn: jwtExpiry(token)?.toISOString().slice(0, 10) ?? null,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Each agent's MCP key, read from the config the hooks read it from.
 *
 * Claude Code can hold more than one: each repo's copy in `~/.claude.json`
 * carries its own bearer, and normally the same one as the user entry. Each
 * distinct key is cancelled, so a copy outliving a hand-removed user entry is
 * not the one credential this command forgets (`readEveryInstalledToken`).
 */
async function installedKeys(home?: string): Promise<{ agent: AgentId; key: string }[]> {
  // An unreadable config holds no key we can name; the local teardown reports it.
  const read = (text: Promise<string>): Promise<string> => text.catch(() => '');
  const claudeKeys = claude.readEveryInstalledToken(await read(claude.readClaudeMcpConfig(home)));
  const keys: { agent: AgentId; key: string | null }[] = [
    ...claudeKeys.map((key) => ({ agent: 'claude' as const, key })),
    { agent: 'codex', key: codex.readInstalledToken(await read(codex.readCodexConfig(home))) },
    {
      agent: 'cursor',
      key: cursor.readInstalledToken(await read(cursor.readCursorMcpJson(home))),
    },
    {
      agent: 'copilot',
      key: copilot.readInstalledToken(await read(copilot.readCopilotMcpConfig(home))),
    },
    {
      agent: 'gemini',
      key: gemini.readInstalledToken(await read(gemini.readGeminiSettings(home))),
    },
  ];
  return keys.flatMap(({ agent, key }) => (key ? [{ agent, key }] : []));
}

function label(credential: Revocation['credential']): string {
  return credential === 'sign-in' ? 'your sign-in' : `the ${AGENT_LABEL[credential]} key`;
}

/**
 * The lines both commands print about the server side. Empty when there was
 * nothing to cancel.
 */
export function renderRevocations(revocations: readonly Revocation[]): string[] {
  if (revocations.length === 0) return [];
  const unreached = revocations.filter((r) => r.outcome === 'not-reached');
  const kept = revocations.filter((r) => r.outcome === 'kept');
  if (unreached.length === 0 && kept.length === 0) {
    return [
      'Harbor cancelled them on its side too, so a copy kept anywhere else no longer works.',
    ];
  }
  const lines: string[] = [];
  const list = (rows: readonly Revocation[], fallback: string): void => {
    for (const r of rows) {
      const until = r.expiresOn ?? 'it expires';
      lines.push(`  ${label(r.credential)}, until ${until} (${r.detail ?? fallback})`);
    }
  };
  if (unreached.length > 0) {
    lines.push(...UNREACHED_HEAD);
    list(unreached, 'no answer');
  }
  if (kept.length > 0) {
    lines.push(
      '⚠ Harbor did not cancel these. They are gone from this machine,',
      '  but a copy kept anywhere else still works:'
    );
    list(kept, 'not cancelled');
  }
  return lines;
}
