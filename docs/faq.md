# FAQ and troubleshooting

## FAQ

<details>
<summary><b>Why not just CLAUDE.md?</b></summary>

Keep it. Harbor reads your CLAUDE.md and AGENTS.md in as rules. The difference:

| | A rules file | Harbor |
|---|---|---|
| What the agent gets | the whole file, every session | the few rules that fit this prompt |
| How it grows | when you edit it | from what your agents ran into, once you approve |
| Repeats and contradictions | pile up | caught before they are saved |
| Several agents | one file per tool, drifting apart | the same rules for every agent |
| Did it help? | you cannot tell | the agent names the rules it used |
| Stopping a bad command | not its job | guardrails, with a reason on record |

</details>

<details>
<summary><b>Do I need an OpenAI or Anthropic key?</b></summary>

No. Recall, search by meaning and capture run on your machine. A key turns on two extras: drafts
from uploaded documents, and rules read from your corrections. Add one with `harbor local keys`; it
stays in `~/.harbor/local/harbor.env` and is sent only to that provider.

</details>

<details>
<summary><b>Will it slow my agent down?</b></summary>

The prompt hook waits at most about 6 seconds on a session's first prompt, and less after. If the app
is slow or stopped, the hook sends nothing and your prompt goes through unchanged.

</details>

<details>
<summary><b>What happens after a reboot?</b></summary>

Nothing runs at login. Your agent's next prompt starts the app again in the background, and the
prompt after that gets its rules.

</details>

<details>
<summary><b>Can I see or edit what it learned?</b></summary>

Yes: `harbor rules`, `harbor review` or the web app. Every rule shows where it came from, and every
change can be undone (`harbor rules restore`).

</details>

## Troubleshooting

Start with `harbor doctor`. It checks the app, the sign-in, each agent's hooks and MCP entry, this
repo, recall delivery and guardrails, and prints the fix for whatever is broken.

| Problem | Fix |
|---|---|
| The agent gets no rules | open a new session: hooks load when a session starts. Then `harbor doctor` |
| The app is not running | `harbor local`. After a reboot, your agent's next prompt starts it again |
| Port 4100 is taken | stop what is on it. Your agents send their key to whatever answers on 4100, so it should be Harbor |
| A rule keeps coming back wrong | `harbor rules edit` or `harbor rules rm`; your agent's next session gets the change |
| Codex ignores the hooks | Codex asks you to trust new hooks once; `harbor doctor` says if it has not |
| The app's log | `~/.harbor/local/server.log` |

## Uninstall

```sh
harbor uninstall
npm uninstall -g harborloop
```

`harbor uninstall` takes Harbor's hooks and MCP entries out of every agent and signs this machine
out. It keeps the app and your rules in `~/.harbor/local`, so you can come back with `harbor local`.
To delete those too, run `harbor local stop` and then remove `~/.harbor`.

## Platforms and requirements

- macOS or Linux. Windows support is coming: `harbor local` first ran on Windows in December 2026
  and is not proven there yet.
- The desktop app: macOS now; Windows and Linux in the next release.
- Node 22.12 or newer.
- At least one of Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI or OpenCode.
- For `--docker`: Docker Desktop with Compose.

## Build from source

```sh
git clone https://github.com/gethrbr/harbor.git
cd harbor
npm ci
scripts/local/harbor-local.sh setup
```

builds the app's image from this checkout and starts it (`scripts/local/harbor-local.sh up | down |
logs | status`).

| Folder | What it is |
|---|---|
| `packages/cli` | `harborloop`: the `harbor` command and the hooks your agents run |
| `packages/backend` | the API: recall, capture, review, guardrails, background jobs |
| `packages/mcp-server` | the MCP server your agents call |
| `packages/frontend` | the web app |
| `packages/ai` | embeddings, model providers, secret and PII masking |
| `packages/desktop` | the desktop app (Electron), installed on its own: see `CONTRIBUTING.md` |
| `docker/local` | the app's image and the launcher that runs it without Docker |
