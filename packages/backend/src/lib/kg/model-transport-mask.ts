/**
 * Name masking for payloads leaving on an agent transport.
 *
 * The MCP tools, the CLI hook's session bundle and the memory-file sync all
 * answer a model we do not run: Claude Code, Claude Desktop, Cursor, a spawned
 * coding agent. Every byte in those responses lands in somebody else's context
 * window, which makes them egress.
 *
 * This is the model-egress rule, and there is no other: no names, emails or the
 * like go to AI agents. Scope (`lib/kg/atom-acl.ts`) decides which atoms reach
 * an agent; this file decides what they may say, by reading their text.
 *
 * It is one-way. There is no unmask. The chat agent masks on the way out and
 * restores on the way back, so a person never sees a pseudonym. Here the
 * response is the destination: it leaves this process and never returns. A
 * reader of the answer therefore sees a pseudonym where they would have seen a
 * person's name. That is a deliberate cost, because the alternative is
 * shipping the workspace's people to a third party on every tool call.
 * `MODEL_TRANSPORT_MASK_DISABLED` exists for the workspace that decides
 * otherwise; it is off by default.
 *
 * The masker is built per request and never cached: pseudonym numbering is
 * assigned in registration order within one context, so a shared context would
 * make one pseudonym mean different people on different requests. The underlying
 * people read is a single indexed query.
 */
// Import the leaf, not the package root. Backend jest maps `@harbor/ai` to a
// mock whose `maskText` is the identity, which would let a suite that checks a
// name disappears from a payload pass against a masker that did nothing. The
// leaf resolves to real source.
import { PIIMaskingContext } from '@harbor/ai/pii-masking';

import { redactTransportIdentifiers } from './transport-identifiers';
import { readWorkspaceRoster, registerRoster } from './workspace-people';

/**
 * Escape hatch for a workspace that would rather read real names in its agent
 * output than mask them. Off unless explicitly set: a deployment that says
 * nothing gets the safe behaviour.
 */
function maskingDisabled(): boolean {
  return process.env.MODEL_TRANSPORT_MASK_DISABLED === 'true';
}

/** Masks free text bound for a model. Identity function when disabled. */
export type ModelTransportMasker = {
  text(value: string): string;
  /**
   * Walk a payload and mask the string values sitting at NAMED KEYS, returning
   * clones. The key list is hand-maintained on purpose, for the reason
   * `redactAtomSecrets` gives one file over: ids, tags, enums, edge back-refs,
   * scores and timestamps must survive byte-for-byte or dedup, ranking and deep
   * links break quietly. Keyed rather than blind is what buys that.
   *
   * A new free-text field is unmasked until it is named, so name it.
   */
  deep<T>(value: T, fields: readonly string[]): T;
  /** {@link deep} over an array, for the row-shaped payloads that read better. */
  rows<T extends Record<string, unknown>>(
    items: T[],
    fields: readonly string[]
  ): T[];
};

const IDENTITY: ModelTransportMasker = {
  text: (value) => value,
  deep: (value) => value,
  rows: (items) => items,
};

/**
 * Build a masker over this workspace's people.
 *
 * Fails closed: `workspaceMaskingContext` throws if the people cannot be read,
 * and this does not catch. A caught failure would return an unmasked payload
 * that looks exactly like a masked one, which is the silent version of the bug
 * this module exists to fix. The routes' own `catch` turns it into a 500.
 */
export async function modelTransportMasker(
  workspaceId: string
): Promise<ModelTransportMasker> {
  if (maskingDisabled()) return IDENTITY;

  const context = new PIIMaskingContext();
  // `handles: true` is safe here and nowhere else: this masker has no unmask
  // half, so an over-eager handle match costs one over-masked response and can
  // never be written back into a stored atom. See `KnownPeopleOptions.handles`.
  // `unlinked: true` is safe for the same one-way reason: an external
  // collaborator needs no Harbor account to be masked by name, because the
  // people list uses the structured connector identities we already store.
  registerRoster(
    context,
    await readWorkspaceRoster(workspaceId, { handles: true, unlinked: true })
  );

  /**
   * The one place a transport string is masked, so the two halves cannot
   * drift: `maskText` handles people (known names, third-party emails, phones,
   * routable IPs) and credentials, then `redactTransportIdentifiers` handles the
   * structured identifiers that are not people and must still not cross to a
   * model we do not run. See `transport-identifiers.ts` for why that second half
   * belongs here and not in `pii-detect`.
   */
  const maskOne = (value: string): string =>
    redactTransportIdentifiers(context.maskText(value));

  const walk = (value: unknown, fields: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, fields));
    if (value === null || typeof value !== 'object') return value;
    // A Date is a value, not a container. Spread, it has no own properties
    // and would come out as `{}`.
    if (value instanceof Date) return value;

    const next: Record<string, unknown> = {
      ...(value as Record<string, unknown>),
    };
    for (const [key, child] of Object.entries(next)) {
      if (fields.includes(key) && typeof child === 'string' && child) {
        next[key] = maskOne(child);
        continue;
      }
      // A named field holding an array of strings. Without this branch the
      // recursion below reaches each string with no key above it and returns
      // it verbatim, so naming such a field would mask nothing.
      if (fields.includes(key) && Array.isArray(child)) {
        next[key] = child.map((item) =>
          typeof item === 'string' && item ? maskOne(item) : walk(item, fields)
        );
        continue;
      }
      // Recurse regardless of the key, because a named field can sit at any
      // depth - `data.pr.body` and `data.comments[].body` are the same field.
      if (child !== null && typeof child === 'object') {
        next[key] = walk(child, fields);
      }
    }
    return next;
  };

  return {
    text: (value) => (value ? maskOne(value) : value),
    deep: <T>(value: T, fields: readonly string[]): T =>
      walk(value, fields) as T,
    rows: (items, fields) => walk(items, fields) as typeof items,
  };
}

/**
 * The free-text fields an atom carries on its way to a model.
 *
 * Hand-maintained on purpose (see `rows` above). `body` is the rule itself and
 * `title` is its summary; both are prose a person wrote, and both routinely
 * name people. Everything else on the row is structural. `card` is a model's
 * one-line reading of `body` (`lib/kg/rule-card.ts`) and names whom the body
 * names, so a row that carries it is masked.
 */
export const ATOM_TEXT_FIELDS = ['body', 'title', 'summary', 'card'] as const;

/**
 * The free-text fields of a file the sync bundles write onto a machine:
 * `Fact` rows.
 *
 * `name` is not here because it is part of where the file lives: a memory's
 * file is named after it. Masked, it would move with the people's pseudonym
 * letters and rename files on disk.
 */
export const SYNCED_FILE_TEXT_FIELDS = ['content', 'description'] as const;
