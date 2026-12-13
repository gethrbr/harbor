# What runs on your computer

## What runs on your computer

Everything below is what `harbor local` sets up. Nothing else is installed, and `harbor uninstall`
takes the agent wiring back out.

### Processes

<details>
<summary>The processes Harbor runs</summary>

| Process | What it is | Listens on |
|---|---|---|
| Harbor launcher | `node ~/.harbor/server/node_modules/harborloop-server/launcher.mjs`, started in the background by `harbor local`. It starts the three below and stops them all if one stops | nothing |
| Backend | the API, the web app and the `/mcp` endpoint your agents call | `127.0.0.1:4100` |
| MCP server | answers the MCP tools; your agents reach it through the backend's `/mcp` | `127.0.0.1`, a free port picked at each start |
| Postgres | embedded Postgres, installed by npm with the app | `127.0.0.1`, a free port picked at each start |
| Hooks | short scripts your agent runs on each prompt, tool call and session end. They exit when done | nothing |
| Daily job | `harbor daily`, started by the prompt hook at most once a day: update check, sign-in renewal, a small report to the local app | nothing |

There is no login item, launch agent or system service. After a reboot the app is down until your
agent's next prompt, when the prompt hook starts it again the way `harbor local` last did.
`harbor local stop` stops it, and it stays stopped until you run `harbor local` again.

With `--docker`, the launcher is replaced by two containers (`harbor-local` and `postgres:17`) that
Docker keeps running.

</details>

### Files

<details>
<summary>The files Harbor keeps</summary>

| Path | What is in it |
|---|---|
| `~/.harbor/server/` | the app: backend, MCP server, web app and the search model. Replaced on each update |
| `~/.harbor/local/harbor.env` | this install's secrets and your optional AI keys. Mode `0600` in a `0700` folder |
| `~/.harbor/local/postgres/` | the database: your rules, how-tos, guardrails and history |
| `~/.harbor/local/objects/` | documents you upload |
| `~/.harbor/local/server.log` | the app's log, started over past 10 MB |
| `~/.harbor/local/server.pid`, `start.json` | the running app, and how to start it again after a reboot |
| `~/.harbor/auth.json`, `install-secret` | this machine's sign-in to the local app |
| `~/.harbor/bin/` | the hook scripts your agents run |
| `~/.harbor/guardrails.json` | the local copy of your guardrails the hooks check against |
| `~/.harbor/repos.json` | which repos you turned Harbor on in |
| `~/.harbor/*.json`, `*.jsonl` | small state files: last update check, guardrail fires waiting to be sent, recall outcomes, locks |

With `--docker`: `~/.harbor-local/harbor.env` and `compose.yml`, plus two Docker volumes for the
data and the database.

Harbor writes nothing into your repos.

</details>

### Agent settings it edits

Harbor adds its own entries and touches nothing else in these files. `harbor uninstall` removes them.

| Agent | Hooks | MCP server |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | `~/.claude.json` |
| Codex | `~/.codex/hooks.json` | `~/.codex/config.toml` |
| Cursor | `~/.cursor/hooks.json` | `~/.cursor/mcp.json` |
| GitHub Copilot CLI | `~/.copilot/hooks/harbor.json` | `~/.copilot/mcp-config.json` |
| Gemini CLI | `~/.gemini/settings.json` | `~/.gemini/settings.json` |
| OpenCode | `~/.config/opencode/plugins/harbor.js` | `~/.config/opencode/opencode.json` |

### Network calls

| Call | When | Turn it off |
|---|---|---|
| npm registry | when you install or update: `harborloop`, then the app package `harborloop-server` | only when you run it |
| `cdn.sheetjs.com` | when you install or update: the spreadsheet reader the app uses, which its maker publishes there and not on npm | only when you run it |
| `registry.npmjs.org/harborloop/latest` | the update check: once a day from the daily job, and when you run `harbor doctor` or `harbor update`. It sends nothing about you; npm sees your IP address | `HARBOR_UPDATE_CHECK=off` (or `DO_NOT_TRACK=1`) in your shell profile stops the daily one |
| `ghcr.io` and Docker Hub | only with `--docker`: the app image and `postgres:17` | only when you run it |
| `github.com/gethrbr/harbor/releases` | only when you run `harbor app`: the desktop app and its checksums file | only when you run it |
| your git remote and GitHub | only when you click Push or Open pull request on a thread in the app | only when you click |
| websites you imported | a daily recheck, only for sites you added yourself | remove the site, or `HARBOR_BACKGROUND_JOBS=off` in `~/.harbor/local/harbor.env`, then `harbor local stop` and `harbor local` |
| OpenAI or Anthropic | only if a key is saved: one you add with `harbor local keys`, or one already in your environment that the first `harbor local` asks about and you say yes to (with no terminal to ask on, it saves none). Text from uploaded documents and your corrections goes there to draft rules | empty the key in `~/.harbor/local/harbor.env`, then `harbor local stop` and `harbor local` |
| `us.i.posthog.com` | only if you said yes to the usage count: once a week, from the daily job ([What Harbor sends](#what-harbor-sends)) | `harbor telemetry off`, or the switch in Settings, Coding agents |

That is the full list. The app shows the same list in Settings, Coding agents, under "What Harbor
sends". The search model ships inside the app package, and the English text data the app reads
images with (tesseract.js) is installed with it; neither is downloaded at run time. The
database tool the app runs at each start (Prisma) has its own version check, and Harbor turns it off.

**Your agents' sign-in.** To label what a chat cost, Harbor checks which kind of sign-in each agent
uses: your plan or an API key (`~/.claude.json`, `~/.codex/auth.json`, `~/.gemini/settings.json`).
It uses the kind only, never a token's value, and sends nothing about your sign-in anywhere.

### What Harbor sends

See [What Harbor sends](../README.md#what-harbor-sends) on the front page: the one count Harbor can
send, off unless you say yes, every field in it, and how to turn it off.

