/**
 * Structured-identifier redaction for the agent transport, and for nothing
 * else.
 *
 * `pii-detect` answers "is this a person or infrastructure?" and deliberately
 * preserves infrastructure, because a redactor would destroy operational
 * knowledge. That is right for the `/ask` answer read by an entitled person and
 * for the embedding that has to still retrieve the runbook afterwards.
 *
 * The agent transport is a different destination. The MCP tools answer a model
 * we do not run (Claude Code, Codex, Cursor), so every byte lands in a third
 * party's context window. `model-transport-mask.ts` already applies a stricter
 * policy for that reason and accepts degraded readability as the price. This
 * module extends the same trade from names to account numbers.
 *
 * It is one-way, like the rest of that transport. There is no unredact, and
 * nothing minted here is ever written back into an atom, so an over-eager match
 * costs one hard-to-read tool result rather than a corrupted row.
 *
 * Type tokens are used rather than `[REDACTED]`. An agent that reads
 * `bucket <bucket>` still knows a bucket was named, that the atom is about
 * object storage, and that it must ask a person for the value. The token keeps
 * the shape of the knowledge while dropping the identifier, as
 * `maskForEmbedding` does with `<email>`.
 *
 * Order matters: composite forms run before their parts. An ARN embeds a
 * 12-digit account id, so `<arn>` must claim it before the bare-account rule
 * can carve it up.
 */

/** One rule in the catalog. Ordered; earlier rules win. */
interface IdentifierRule {
  readonly token: string;
  readonly pattern: RegExp;
  /** Why this shape identifies an organisation or its estate. */
  readonly why: string;
}

const RULES: readonly IdentifierRule[] = [
  {
    token: '<arn>',
    // Composite: must precede the bare account-id rule, which would otherwise
    // punch a hole in the middle of the ARN and leave the rest readable.
    pattern: /\barn:aws[a-z-]*:[^\s"'`,)\]]+/g,
    why: 'an ARN names the account, the region and the exact resource',
  },
  {
    token: '<aws-account>',
    // Exactly 12 digits, standalone. Epoch seconds are 10 and epoch millis are
    // 13, so this shape is rarely anything else in our prose.
    pattern: /\b\d{12}\b/g,
    why: 'an AWS account id identifies the customer estate',
  },
  {
    token: '<bucket>',
    // Must not END on a dot, or a bucket closing a sentence swallows the
    // full stop and the prose loses its punctuation.
    pattern: /\bs3:\/\/[A-Za-z0-9._-]*[A-Za-z0-9_-](?:\/[^\s"'`,)\]]*)?/g,
    why: 'a bucket URI names customer storage and is probed directly',
  },
  {
    token: '<object-id>',
    // Payment-provider-style prefixed object ids. `sk_live_`/`rk_live_` are credentials
    // and are already `[REDACTED]` upstream by `redactSecretsInString`.
    //
    // `(?![A-Za-z]+\b)` refuses a purely alphabetic suffix. The prefixes are
    // ordinary English stems, so without it the rule would eat snake-cased
    // words such as `prod_database` and `sub_projects`. A real object id is a
    // base62 body and is essentially never all letters. The residual miss is an
    // 8+ character all-letter id, which is rare.
    pattern:
      /\b(?:cus|acct|sub|inv|pi|ch|cs|prod|price|seti|tok)_(?![A-Za-z]+\b)[A-Za-z0-9]{8,}\b/g,
    why: 'a payment-object id resolves to one named customer',
  },
  {
    token: '<invoice>',
    pattern: /\bINV-\d{4}-\d{3,}\b/gi,
    why: 'an invoice number resolves to one named customer',
  },
  {
    token: '<internal-host>',
    // `.internal`, `.corp`, `.intranet`, `.lan` only.
    //
    // `.local` is deliberately excluded. `PIIMaskingContext` mints its email
    // pseudonyms in the `external.local` domain, and this module runs after it,
    // so a `.local` rule would eat `client_a@external.local` and destroy the
    // pseudonym a reader still needs.
    // Lazy on the left and greedy on the right, so the whole fqdn goes; a
    // trailing optional label would leave `<host>.com` in the output, which
    // still names the company.
    //
    // The leading lookahead excludes property accesses such as `this.internal`.
    // Only the single-label case is excluded, and only for words that are
    // bindings rather than hosts, so `vault.internal` and `db.prod.internal`
    // are still redacted.
    pattern:
      /\b(?!(?:this|self|that|super|globalthis|window|document|process|module|exports|console|require|target|source|parent|child|root|state|config|options|opts|props|params|args|data|meta|info|detail|details|item|value|result|response|request|req|res|ctx|err|error|obj|node)\.(?:internal|corp|intranet|lan)\b)[a-z0-9-]+(?:\.[a-z0-9-]+)*?\.(?:internal|corp|intranet|lan)(?:\.[a-z0-9-]+)*\b/gi,
    why: 'an internal hostname maps the private network',
  },
  {
    token: '<cidr>',
    // The `/nn` suffix is required. A bare address is `pii-detect`'s call, and
    // its reserved-range carve-out is a golden negative this must not reach.
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}\b/g,
    why: 'a CIDR block maps the private network topology',
  },
];

/**
 * Replace structured identifiers with type tokens.
 *
 * Pure and idempotent: every token is `<…>`, which matches none of the rules
 * above, so running twice changes nothing.
 */
export function redactTransportIdentifiers(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, rule.token);
  }
  return out;
}

/** The catalog, for the test that pins each rule to a worked example. */
export const TRANSPORT_IDENTIFIER_RULES = RULES;
