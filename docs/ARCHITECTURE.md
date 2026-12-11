# Architecture

This is how Harbor is built: the packages, the processes they become on a user's
computer, where data is kept, and how a request moves through it. For what each piece
does for the user, read the [README](../README.md). For the security design, read
[SECURITY_MODEL.md](SECURITY_MODEL.md).

## The short version

Harbor is a local app. `harbor local` installs it on the user's computer and connects
the user's coding agents to it. Two kinds of connection exist:

- **Hooks.** Small scripts each agent runs on a prompt, a tool call and the end of a
  session. They call the app over HTTP on `127.0.0.1:4100`.
- **MCP.** Each agent's MCP config points at `http://localhost:4100/mcp`, where the
  agent calls five Harbor tools.

The app stores everything in an embedded Postgres on the same computer. Nothing in the
request path leaves the machine.

```mermaid
flowchart LR
  agent["Coding agent"] -- "hook runs" --> hooks["Hooks<br/>~/.harbor/bin"]
  hooks -- "HTTP, runner or MCP token" --> backend
  agent -- "MCP over HTTP, MCP token" --> backend
  browser["Browser or desktop app"] -- "session cookie" --> backend
  subgraph app["Harbor app"]
    backend["Backend<br/>127.0.0.1:4100<br/>API, web app, /mcp"]
    mcp["MCP server<br/>127.0.0.1, free port"]
    db[("Postgres<br/>127.0.0.1, free port")]
    backend -- "/mcp piped" --> mcp
    mcp -- "/v1/mcp-proxy, MCP secret" --> backend
    backend --> db
    mcp -- "token checks" --> db
  end
  cli["harbor CLI"] -- "runner token" --> backend
```

## Packages

The repo is an npm workspace. Each folder under `packages/` is one part.

| Package | Published as | What it does |
|---|---|---|
| [`packages/cli`](../packages/cli) | `harborloop` (and six `@gethrbr/harborloop-<platform>` packages holding the compiled binary) | The `harbor` command. Installs and starts the local app, wires each agent's hooks and MCP entry, and holds the hook scripts in `src/hooks/`. Every page of the app is also a command here. |
| [`packages/backend`](../packages/backend) | part of `harborloop-server` | The API, written with Express and Prisma. Recall and search, capture of what agents learn, review, guardrails, Spaces, how-tos, handoffs and the background jobs. In the local edition it also serves the web app and pipes `/mcp` to the MCP server. |
| [`packages/mcp-server`](../packages/mcp-server) | part of `harborloop-server` | The MCP server. It answers the five tools (`harbor_get_knowledge`, `harbor_record_learning`, `harbor_revoke_learning`, `harbor_save_how_to`, `harbor_handoff`), checks the agent's MCP token, and forwards each tool call to the backend's `/v1/mcp-proxy/*` routes. |
| [`packages/frontend`](../packages/frontend) | part of `harborloop-server` | The web app, built with React Router as a static single-page app for the local edition. The backend serves it from the same origin as the API. |
| [`packages/ai`](../packages/ai) | bundled into the others | Shared code for model calls: local embeddings (the `all-MiniLM-L6-v2` model run on the user's computer), the one place model provider calls go through (`src/lib/llm.ts`), and secret and PII masking. |
| [`packages/desktop`](../packages/desktop) | the desktop app zips on GitHub releases | An Electron window around the local app, plus the file writes only a program on the user's computer can make (rules files, agent settings), each shown as a diff and made only on a yes. Not part of the root npm install. |
| [`docker/local`](../docker/local) | `harborloop-server`, and the image `ghcr.io/gethrbr/harbor-local` | The launcher that runs the app without Docker (`server/launcher.mjs`), and the Dockerfile for `harbor local --docker`. |

`harborloop-server` is one npm package holding the built backend, MCP server, web app
and search model. `harbor local` installs it into `~/.harbor/server/`.

## Processes

`harbor local` starts the launcher in the background. The launcher
([`docker/local/server/launcher.mjs`](../docker/local/server/launcher.mjs)) starts the
rest, and stops all of them if one stops.

| Process | Listens on | Role |
|---|---|---|
| Launcher | nothing | Starts Postgres, runs database migrations, starts the MCP server and the backend. |
| Postgres | `127.0.0.1`, a free port picked at each start | Embedded Postgres from the `embedded-postgres` npm package. Started with `listen_addresses=127.0.0.1` and a per-install password. |
| MCP server | `127.0.0.1`, a free port picked at each start | See the table above. Reached by agents only through the backend's `/mcp`. |
| Backend | `127.0.0.1:4100`, and `[::1]:4100` so no other program can take `localhost:4100` | The API under `/v1`, the web app's pages, and `/mcp`. |
| Hooks | nothing | One short process per agent event. Each reads stdin from the agent, may call the backend, prints its answer and exits. |
| Daily job | nothing | `harbor daily`, started by the prompt hook at most once a day: update check, sign-in renewal, a small report to the local app, and the weekly usage count if the user said yes. |

There is no system service. After a reboot, the next prompt hook starts the app again
the way `harbor local` last did. With `--docker`, two containers (`harbor-local` and
`postgres:17`) replace the launcher, and the app's port is published on `127.0.0.1`
only.

The desktop app is a separate process the user opens. Its window loads the local app
from `localhost`, and its main process uses the CLI's code and saved sign-in to talk to
the same backend.

## Data stores

| Store | Where | What is in it |
|---|---|---|
| Postgres | `~/.harbor/local/postgres/` | Rules (conventions), memories, how-tos and their versions, guardrails and their fire counts, Spaces, sessions, review items and history. The schema is [`packages/backend/prisma/schema.prisma`](../packages/backend/prisma/schema.prisma); the local edition's migrations are in [`packages/backend/prisma-local/migrations/`](../packages/backend/prisma-local/migrations). |
| Data folder | `~/.harbor/local/objects/` | Uploaded documents, and the knowledge manager's JSON files (`knowledge/<workspace>/snapshot.json`, `state.json`, `history.json`; see [`packages/backend/src/knowledge/store.ts`](../packages/backend/src/knowledge/store.ts)). |
| Install secrets | `~/.harbor/local/harbor.env` | The database password, the install secret, the signing keys (JWT, CSRF, MCP) and the encryption key, all random per install. Optional OpenAI or Anthropic keys. File mode `0600`. |
| CLI state | `~/.harbor/` | The sign-in (`auth.json`, `install-secret`), the hook scripts (`bin/`), the local copy of guardrails the hooks check (`guardrails.json`, `guardrails.synced.json`), which repos are turned on (`repos.json`) and small state files. |

The README's [Files](../README.md#files) section lists every path.

## Request flows

### Recall, before a prompt

1. The agent runs Harbor's prompt hook (`packages/cli/src/hooks/session-context.mjs`)
   with the prompt on stdin.
2. The hook checks that the repo is turned on, then redacts secrets from the prompt
   (`redactSecrets` in `_session-read.mjs`).
3. It sends the redacted prompt to the backend's `/v1/context/*` routes with its MCP
   token, under a short deadline.
4. The backend searches the user's rules by meaning (local embeddings) and by keyword,
   merges the two lists with reciprocal rank fusion
   ([`packages/backend/src/lib/kg/rank-fusion.ts`](../packages/backend/src/lib/kg/rank-fusion.ts)),
   and keeps only rules over a similarity bar.
5. The hook prints the rules back to the agent, which adds them to its context. If the
   backend is slow or down, the hook prints nothing and the prompt goes on.

### Guardrails, before a tool call

1. The agent runs the tool-call hook with the command, file path or MCP tool it is about
   to use.
2. The hook matches it against the local guardrail files in `~/.harbor/`. No network
   call is on this path.
3. In `observe` mode it only counts. In `hold` or `block` mode it refuses, with the
   reason and a code for `harbor allow-once`.
4. Fires are written to `~/.harbor/guardrail-fires.jsonl` and sent to the local app
   later, at the end of the session.

### Capture, through MCP

1. The agent calls an MCP tool, such as `harbor_record_learning`, at
   `http://localhost:4100/mcp` with its MCP token.
2. The backend pipes `/mcp` byte for byte to the MCP server
   ([`packages/backend/src/middleware/local-mcp-pipe.ts`](../packages/backend/src/middleware/local-mcp-pipe.ts)).
3. The MCP server checks the token, validates the tool's arguments with a zod schema,
   and calls the backend's `/v1/mcp-proxy/*` route with the shared MCP secret and the
   agent's token.
4. The backend compares the new learning with the rules near it (same, narrower, new,
   or a reversal), then saves it, strengthens an old rule, or puts it in review.

### The web app and the CLI

- `harbor ui` asks the backend for a one-time browser link. Opening it sets an HttpOnly
  session cookie and opens the web app. From then on the web app calls `/v1/*` with the
  cookie, a session key header and a CSRF token.
- The CLI signs in once by sending the install secret to `POST /v1/auth/local-token` and
  gets a runner token (a signed JWT), saved in `~/.harbor/auth.json`. It uses that token
  for its API calls and to get the MCP token the hooks and agents use.

### Background jobs

While the app runs, the backend runs jobs on timers
([`packages/backend/src/jobs/`](../packages/backend/src/jobs)): labelling new rules,
merging duplicates, settling conflicts, repairing the search index, rechecking imported
websites, and letting unused rules fade. `HARBOR_BACKGROUND_JOBS=off` turns them off.

## Outside the machine

Harbor makes no network call in the request paths above. The full list of outside calls
(npm update check, desktop download, sites the user imported, model providers only with
the user's own key, and the opt-in weekly count) is in the README's
[Network calls](../README.md#network-calls) section.

## Build and release

CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) type-checks, lints and
tests every package, then runs a new user's first run end to end. The Release workflow
([`.github/workflows/release.yml`](../.github/workflows/release.yml)) builds the CLI
binaries, `harborloop-server`, the desktop zips and the Docker image, and publishes them
from GitHub Actions only. See [CONTRIBUTING.md](../CONTRIBUTING.md#releasing).
