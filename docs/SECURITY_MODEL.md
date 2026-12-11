# Security model

This page says what security you can expect from Harbor and what you cannot, then gives
the assurance case: the threats Harbor is built against, where its trust boundaries are,
how secure design principles are applied, and how common weaknesses are countered, with
pointers to the code.

To report a problem, see [SECURITY.md](../SECURITY.md). For how the parts fit together,
see [ARCHITECTURE.md](ARCHITECTURE.md).

## What you can expect

- **It runs on your computer only.** The backend listens on `127.0.0.1:4100` (and
  `[::1]:4100`). The MCP server and Postgres listen on `127.0.0.1`. With `--docker`, the
  port is published on `127.0.0.1` only. Nothing listens on a network interface.
- **Your data stays on your computer.** Prompts, rules, code and the database are not
  sent anywhere. The only outside calls are the ones listed in the README's
  [Network calls](../README.md#network-calls): the npm update check, the desktop app
  download when you run `harbor app`, websites you imported yourself, OpenAI or Anthropic
  only if you add your own key, and the anonymous weekly count only if you said yes.
- **Every caller needs a credential from this install.** There is no login screen, but
  the app refuses any request without one, except the health check and the two sign-in
  steps.
- **Secrets are redacted before a prompt reaches the app.** The prompt hook removes API
  keys, tokens, private keys, passwords in URLs and similar before it sends anything.
- **Your agents keep working if Harbor fails.** A slow or stopped app means the hook
  sends nothing and the prompt goes on.

## What you cannot expect

- **Guardrails are a seatbelt, not a security boundary.** They match commands, file
  writes and MCP calls a cooperating agent is about to make. An agent that wants to get
  around them can, for example by writing a script and running it in a way no guardrail
  matches. If the guardrail check itself fails, the command goes through.
- **No protection from someone who already controls your user account.** Anything
  running as you can read `~/.harbor`, including the install secret, and so can act as
  you in Harbor.
- **No encryption of the database at rest** beyond your disk's own. The data is
  protected by file permissions (`~/.harbor/local/harbor.env` is `0600`).
- **Redaction is pattern based.** It catches the common secret formats
  ([`packages/ai/src/lib/secret-patterns.ts`](../packages/ai/src/lib/secret-patterns.ts),
  [`packages/cli/src/hooks/_session-read.mjs`](../packages/cli/src/hooks/_session-read.mjs)),
  not every secret.
- **The desktop app for macOS is ad-hoc signed and not notarized.** Its zips come with
  `SHA256SUMS.txt`, which `harbor app` checks before it unpacks anything. The Docker
  image is not signed.
- **Only the latest release gets security fixes** ([SECURITY.md](../SECURITY.md)).

## Assurance case

The claim: on a single-user computer, Harbor does not let anyone but that user read or
change their Harbor data, and it does not send that data off the computer unless the
user set that up. The sections below give the argument and the evidence.

### Threat model

| Who | What they could try | Main defence |
|---|---|---|
| Another local user on the same computer | Call the app on port 4100, read `~/.harbor`, take over `localhost:4100` | Every route needs a credential from the install; the install's files are private to the user; the backend holds both `127.0.0.1` and `[::1]` so no other program can answer on `localhost:4100` |
| A web page open in the user's browser | Send requests to `127.0.0.1:4100` (CSRF), or point its own domain at `127.0.0.1` (DNS rebinding), to read rules or write a rule that steers an agent | Host check, Origin check, no form bodies, a credential on every route, CSRF tokens, CORS for the web app's origin only |
| A malicious repo, file or prompt that steers the agent | Make the agent record a harmful rule, leak data through an MCP tool, or run a dangerous command | Captured learnings are compared with existing rules and a reversal goes to review; the MCP server has five fixed tools; guardrails can hold or block commands (with the limits above); hooks redact secrets |
| A compromised dependency or build | Ship malicious code in a package Harbor installs or publishes | Pinned Actions, Dependabot, OSV and Scorecard checks, npm trusted publishing with provenance, no npm token anywhere, publish jobs that install nothing, no install scripts in `harborloop-server` |

Out of scope, as in [SECURITY.md](../SECURITY.md): someone who already controls the
user's account, and problems in the coding agents themselves.

### Trust boundaries

1. **Browser to local app.** Any page the user visits can send requests to
   `127.0.0.1`. The backend's front door,
   [`packages/backend/src/middleware/local-edition-gate.ts`](../packages/backend/src/middleware/local-edition-gate.ts),
   runs before every router and refuses, in order: a `Host` that is not `localhost`,
   `127.0.0.1` or `[::1]`; an `Origin` that is not the app's own web origin; a
   urlencoded or `text/plain` body (what an HTML form sends); and any request without a
   credential, except the health check and the two sign-in steps. The browser's
   credential is an HttpOnly session cookie bound to a session key the page sends in a
   custom header ([`packages/backend/src/lib/auth/local-session.ts`](../packages/backend/src/lib/auth/local-session.ts)),
   which another origin cannot send without a preflight the gate refuses.
2. **Agent to hooks and MCP.** Hooks run as the user's own process and call the app with
   the MCP token from the agent's config. The MCP server
   ([`packages/mcp-server/src/lib/local-edition.ts`](../packages/mcp-server/src/lib/local-edition.ts))
   answers only a loopback `Host` with no `Origin`, so a web page cannot call it, and it
   checks the HMAC-signed MCP token on every call
   ([`packages/mcp-server/src/auth/mcp-token.ts`](../packages/mcp-server/src/auth/mcp-token.ts)).
   The MCP server reaches the backend's `/v1/mcp-proxy/*` routes with a shared secret
   checked in constant time
   ([`packages/backend/src/routes/mcp-proxy.routes.ts`](../packages/backend/src/routes/mcp-proxy.routes.ts)).
   What Harbor hands an agent is treated as trusted context by that agent, which is why
   boundary 1 is closed so tightly.
3. **CLI to local app.** The CLI signs in by sending the install secret (random per
   install, kept in a `0600` file) to `POST /v1/auth/local-token`, compared in constant
   time ([`packages/backend/src/routes/local-auth.routes.ts`](../packages/backend/src/routes/local-auth.routes.ts)),
   and gets a signed runner token. JWTs are verified with the algorithm pinned to HS256.
4. **Desktop app page to the computer.** The Electron window runs with
   `contextIsolation`, `sandbox` and no `nodeIntegration`. The page can only call the
   functions in the preload bridge, and the main process answers only calls from the
   local app's own origin, in the app's own window. Navigation and redirects off that
   origin are stopped, and permission requests (camera, location and so on) are refused
   ([`packages/desktop/src/main.ts`](../packages/desktop/src/main.ts)). Every file write
   is shown as a diff and made only on a yes.
5. **App to the network.** The only outbound paths are the ones in the README. Fetching a
   website the user imported goes through `safeFetch`
   ([`packages/backend/src/lib/utils/ssrf-protection.ts`](../packages/backend/src/lib/utils/ssrf-protection.ts)),
   which refuses private, loopback and link-local addresses, re-checks every redirect,
   and connects only to the addresses it checked. Model calls go through one module
   ([`packages/ai/src/lib/llm.ts`](../packages/ai/src/lib/llm.ts)), and only when the user
   added a key. A backend test fails when code outside a short allowlist imports a
   provider SDK directly
   ([`no-llm-leak.test.ts`](../packages/backend/src/__tests__/architecture/no-llm-leak.test.ts)).

### Secure design principles

| Principle | How Harbor applies it |
|---|---|
| Least privilege | Every process binds to loopback only. The release workflow's default token is read-only; each job asks for only the permission it needs, and the jobs that can publish to npm install nothing and run only this repo's scripts ([`.github/workflows/release.yml`](../.github/workflows/release.yml)). The desktop page reaches the computer only through a fixed bridge. |
| Fail-safe defaults | A request with no credential is refused. A new guardrail starts in `observe` mode, which only counts. The usage count is off unless the user types `y`. The web page is not served until the user asks for it with `harbor ui`. On the other side, availability wins on the agent's path by design: if Harbor fails, hooks add nothing and do not block the agent. |
| Complete mediation | The local edition gate sits in front of every router, so no route can forget the check. The few routers that authenticate themselves (`/v1/runner`, `/v1/context`, `/v1/mcp-proxy`, `/mcp`) check a credential on every request. |
| Economy of mechanism | One port, one front door, one module for model calls, one list of CSRF-exempt paths shared by the CSRF check and the Origin check ([`packages/backend/src/middleware/security.ts`](../packages/backend/src/middleware/security.ts)). |
| Separation of privilege | Publishing a release needs a merged version bump, a GitHub release on a protected `v*` tag, and the `npm-release` environment; no single laptop can publish. |
| Open design | All of this is in the open-source code; the secrets are random per install, not built in. |
| Psychological acceptability | Errors say what went wrong and what to do. `harbor doctor` checks every part and prints the fix. |

### Common weaknesses and how they are countered

| Weakness | Counter | Where |
|---|---|---|
| Cross-site request forgery (CWE-352) | Double-submit CSRF tokens from `csrf-csrf` on every state-changing request that uses the browser cookie; the exempt paths are cookie-free and authenticate by token or secret. The gate also refuses form bodies and foreign Origins. | [`security.ts`](../packages/backend/src/middleware/security.ts), [`local-edition-gate.ts`](../packages/backend/src/middleware/local-edition-gate.ts) |
| DNS rebinding | `Host` must be a loopback name, in the backend and in the MCP server. | [`local-edition-gate.ts`](../packages/backend/src/middleware/local-edition-gate.ts), [`local-edition.ts`](../packages/mcp-server/src/lib/local-edition.ts) |
| Port takeover on `localhost` | The backend also holds `[::1]:<port>` and exits if another program has it. | [`server.ts`](../packages/backend/src/lib/utils/server.ts) |
| Timing attacks on secrets (CWE-208) | `crypto.timingSafeEqual` for the install secret, the MCP secret, MCP token signatures and the session key. | `local-auth.routes.ts`, `mcp-proxy.routes.ts`, `mcp-token.ts`, `local-session.ts` |
| Brute force | `POST /v1/auth/local-token` is limited to 30 tries per 15 minutes, runner-token refresh to 120 and revoke to 5. The general API limiter skips loopback callers, so on a local install it does not apply. The install secret is 32 random bytes, so guessing is not practical. | [`security.ts`](../packages/backend/src/middleware/security.ts), [`middleware.ts`](../packages/backend/src/lib/utils/middleware.ts) |
| SQL injection (CWE-89) | Database access goes through Prisma. The raw queries that exist use Prisma's tagged templates, which send values as parameters. No `$queryRawUnsafe` or `$executeRawUnsafe` is used in the backend or MCP server source. | `packages/backend/src`, `packages/mcp-server/src` |
| Server-side request forgery (CWE-918) | `safeFetch` checks every resolved address and every redirect. | [`ssrf-protection.ts`](../packages/backend/src/lib/utils/ssrf-protection.ts) |
| Oversized or deeply nested input (CWE-400) | JSON bodies are capped in bytes and in entries (10,000) before parsing; uploads are capped at 10 MB and to `.md`, `.txt`, `.csv`, `.pdf` and `.docx`; `hpp` stops repeated query parameters. | [`json-entry-limit.ts`](../packages/backend/src/lib/utils/json-entry-limit.ts), [`knowledge-source.routes.ts`](../packages/backend/src/routes/knowledge-source.routes.ts) |
| Clickjacking and content injection in the web app | The web app's page gets a Content Security Policy that allows scripts from its own origin plus the hashes of its own inline scripts and nothing else, and `frame-ancestors 'none'`. Helmet adds `X-Frame-Options: DENY` and `nosniff` to every response. | [`local-web-app.ts`](../packages/backend/src/middleware/local-web-app.ts), [`security.ts`](../packages/backend/src/middleware/security.ts) |
| Secrets in prompts | Hooks redact secrets before sending; names and emails are masked in what Harbor hands an agent. | [`_session-read.mjs`](../packages/cli/src/hooks/_session-read.mjs), [`pii-masking.ts`](../packages/ai/src/lib/pii-masking.ts) |
| Tampered downloads | `harbor app` checks the desktop zip against the release's `SHA256SUMS.txt`; npm packages carry provenance. | [`app.ts`](../packages/cli/src/commands/app.ts), [SECURITY.md](../SECURITY.md#verifying-a-release) |
| Vulnerable dependencies | Dependabot for npm, the desktop lockfile, Actions and Docker; OSV-Scanner reads [`osv-scanner.toml`](../osv-scanner.toml), where each ignored advisory has a written reason. | [`.github/dependabot.yml`](../.github/dependabot.yml) |

### Input validation

Input from outside the process is checked at the edge, but not by one mechanism
everywhere. To be exact about coverage:

- **Most web app routes** validate the body, query and path parameters against a zod
  schema before the handler runs (`validateSchema` in
  [`packages/backend/src/lib/validations/validate-schema.ts`](../packages/backend/src/lib/validations/validate-schema.ts),
  with the schemas beside it). A request that does not match gets a 400. Zod schemas
  describe the allowed shape and types; many of them also bound lengths and list
  allowed values, but not every field is an allowlist.
- **The MCP tools** validate their arguments with zod schemas in the MCP server
  ([`packages/mcp-server/src/tools/`](../packages/mcp-server/src/tools)).
- **The hook and MCP-proxy routes** (`/v1/context/*`, `/v1/mcp-proxy/*`) and the sign-in
  routes (`/v1/auth/local-*`, `/v1/auth/runner-token/*`) do not use route-level schemas.
  Their handlers check types and required fields by hand (for example
  `typeof sessionId !== 'string'` gives a 400), and some fields are trimmed or capped in
  code. This is narrower than a full schema: an unexpected extra field is ignored rather
  than refused.
- **Every JSON body** is limited in size and entry count before parsing, on all routes
  (one route, the CLI's session report, has the byte cap only).
- **Rules text itself** is free text by design: it is what the user and their agents
  wrote. Harbor does not try to judge whether a rule is safe, which is why reversals go
  to review. The web app renders rule text through React, which escapes it; its one
  raw-HTML use is a constant theme script in `root.tsx`, allowed by its hash.

Moving the hand-checked routes to schemas is a known gap, not yet done.

## Checking this page

Each claim above points at code. If you find one that is wrong, please open an issue, or
report it privately if it is a security problem.
