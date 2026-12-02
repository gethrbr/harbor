/**
 * The credential patterns every layer that handles secret-bearing strings uses:
 * the LLM egress chokepoint, message persistence, stream summaries and the log
 * boundary. A match becomes `[REDACTED]` before bytes leave the process.
 *
 * Conservative: a credential must never pass, and normal prose must never be
 * mangled. It lives in `packages/ai` so the egress chokepoint can reach it;
 * `pii-detect` asks "is this a person?", and a deploy key is not one. The
 * backend's `lib/utils/secret-patterns.ts` re-exports it. Redaction is one-way:
 * there is no unredact, so `[REDACTED]` is the final value.
 */

/** What every match becomes. Exported so a caller can drop it instead. */
export const REDACTED = '[REDACTED]';

/**
 * The catalog. Exported for `packages/cli`'s parity test only: the hooks keep a
 * copy (they import nothing outside their own folder), and that test fails if
 * the two drift. Every caller redacts through `redactSecretsInString`.
 */
export const SECRET_PATTERNS: readonly RegExp[] = [
  // AWS Access Key IDs, long-lived (AKIA) and temporary STS ones (ASIA)
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // AWS secret access keys: 40 characters after the setting's name, as an
  // env var, in ~/.aws/credentials, or as STS JSON's `SecretAccessKey`.
  // The generic rule below wants `=` or `:` right after `secret`.
  /(?:aws_?)?secret_?access_?key["']?\s*(?:[=:]\s*)?["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi,
  // GitHub tokens: classic PAT (ghp_), OAuth (gho_), user/server-to-server
  // (ghu_/ghs_), refresh (ghr_). The single most relevant shape for the
  // source-control connector, so cover every prefix, not just ghp_/ghs_.
  /\bgh[posur]_[A-Za-z0-9_]{36,}\b/g,
  // GitHub fine-grained PATs (github_pat_…): a distinct, longer shape.
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  // GitLab tokens
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  // Anthropic API keys: must precede the generic `sk-` rule so they don't
  // get truncated to just the `sk-` prefix. The body is base64url, so `_` is
  // in it too: without it the rule would stop short and leave the tail.
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  // OpenAI's prefixed key forms (space, service account and the like).
  // The generic rule below stops at their first `-` or `_`.
  /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g,
  // OpenRouter keys: the generic rule below stops at `or-`.
  /\bsk-or-v1-[A-Za-z0-9]{32,}/g,
  // OpenAI API keys (legacy)
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  // Slack tokens (bot, user, workspace, app)
  /\bxox[bpas]-[A-Za-z0-9-]+\b/g,
  // Slack app-level tokens
  /\bxapp-[0-9]-[A-Za-z0-9-]{20,}/g,
  // Google API keys: 35 characters after `AIza`, which may end in `-`, where
  // a closing `\b` would fail
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  // npm, Hugging Face and PyPI tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\bpypi-AgE[A-Za-z0-9_-]{50,}/g,
  // Tokens for sources Harbor connects: Linear API and OAuth keys,
  // Notion integration tokens (`ntn_`, and the legacy `secret_` with exactly
  // its 43-character body, so `secret_key` and other prose stay), Atlassian
  // API tokens, and Paddle live and sandbox keys.
  /\blin_(?:api|oauth)_[A-Za-z0-9]{32,}\b/g,
  /\bntn_[A-Za-z0-9]{40,}\b/g,
  /\bsecret_[A-Za-z0-9]{43}\b/g,
  /\bATATT[A-Za-z0-9_=-]{20,}/g,
  /\bpdl_(?:live|sdbx)_apikey_[A-Za-z0-9_]{20,}/g,
  // Bearer tokens in headers
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
  // JWTs (header.payload pattern, three-segment match enforced so prose
  // containing `eyJ...` alone doesn't trip)
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // JWTs without signature (some HMAC-debug shapes), as a fall-through
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // Passwords in URLs (user:password@host). Only the password is matched, so
  // `postgres://meter:pw@db` keeps its scheme, user and host. It holds anything
  // but whitespace and ends at the `@` a host follows, so an email later in the
  // query stays out. A port then a path (`https://host:8080/users/@me`) and this
  // pattern's own `[REDACTED]` are left alone; the user may be empty. Every
  // quantifier is bounded (1024 characters), so matching stays linear.
  /(?<=:\/\/[^:\s/?#[\]]*:)(?!\d{1,5}[/?#])(?!\[REDACTED\]@)\S{1,1024}?(?=@[^\s@/?#]{0,253}(?:[/?#:\s]|$))/g,
  // Sentry DSN keys, `https://<32 hex>@host/id`. Only the key, so the
  // DSN still says where it points, like the password above. After that rule,
  // which cannot see a password behind a redacted user: in the legacy
  // `key:secret@` shape it takes the secret first, then this takes the key.
  /(?<=:\/\/)[0-9a-f]{32}(?=[:@])/g,
  // Generic API key patterns in env vars / configs
  /(?:api[_-]?key|secret|password|token|auth)\s*[=:]\s*['"]?[A-Za-z0-9._~+/=-]{16,}['"]?/gi,
  // PEM private keys. The body stops at the next BEGIN, so a text of many
  // headers and no END is read once, not once per header (quadratic). A key cut
  // before its END is the next pattern's.
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g,
  // A private key cut before its END line, by an excerpt or a tail:
  // the header and the base64 lines after it, raw or JSON-escaped. At least
  // 16 characters of key, so prose that names the header is left alone.
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\\[nr]|[A-Za-z0-9+/=\r\n]){16,}/g,
  // sk_ and rk_ live or test keys
  /\b[sr]k_(live|test)_[A-Za-z0-9]{20,}\b/g,
  // Twilio Auth Tokens (32 hex chars near a twilio/auth_token mention)
  /\b[0-9a-f]{32}\b(?=.*(?:twilio|auth_token))/gi,
  // Sendgrid
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,
];

/**
 * Redact every known credential pattern from `text`. Pure; allocates a
 * single new string only if a match was found (returns the original
 * reference otherwise, so the log hot-path can short-circuit cheaply).
 */
export function redactSecretsInString(text: string): {
  text: string;
  wasRedacted: boolean;
} {
  let wasRedacted = false;
  let result = text;

  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const replaced = result.replace(pattern, () => {
      wasRedacted = true;
      return REDACTED;
    });
    result = replaced;
  }

  return { text: result, wasRedacted };
}
