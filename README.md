<h1 align="center">Harbor</h1>

<p align="center">
  <b>Your coding agents forget everything between sessions. Harbor keeps what they learn, on your machine, and hands the right rule back at the right moment.</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/harborloop"><img src="https://img.shields.io/npm/v/harborloop" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-22.12%2B-brightgreen" alt="Node 22.12 or newer">
  <img src="https://img.shields.io/badge/works%20with-Claude%20Code%20%7C%20Codex%20%7C%20Cursor%20%7C%20Copilot-555" alt="Works with Claude Code, Codex, Cursor and Copilot">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#your-agents">Your agents</a> ·
  <a href="#the-harbor-command">Commands</a> ·
  <a href="#mcp-tools">MCP tools</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

---

Your agent works out that this repo uses pnpm, that the API runs on port 4100,
that a migration must never be reset. Then the session ends and it forgets, and
tomorrow it makes the same mistake again.

Harbor turns those lessons into rules. Before every prompt it finds the few
rules that fit the task and hands them to the agent. The agent names the rules
it used, so you can see what helped. When a session ends, what the agent
learned is proposed as a new rule for you to keep or drop.

- **Local.** The app, its database and its search model run on your machine.
  It listens on `127.0.0.1` only.
- **No account and no AI key.** Search runs on a small embedding model that
  ships with the app. Your own coding agent does the checks a key would do.
- **One set of rules for every agent.** Claude Code, Codex, Cursor and GitHub
  Copilot get the same rules, from the same place.
- **You stay in charge.** A rule goes live when you approve it. Every rule
  shows where it came from, and every change can be undone.

## Quick start

```sh
npm install -g harborloop
harbor local
```

That's it. `harbor local`:

1. installs the app on this machine (a few hundred MB, once),
2. starts it, with its own Postgres, on `127.0.0.1:4100`,
3. connects every coding agent it finds (hooks and an MCP server),
4. turns Harbor on in the repo you are standing in, and offers to bring in the
   rules your repo already wrote (CLAUDE.md, AGENTS.md, Cursor rules, Copilot
   instructions) for you to approve.

Then open a new session in your agent and work as usual. To see it working:

```sh
harbor doctor    # every part, checked, with the fix for anything broken
harbor ui        # open the web app, signed in
```

<details>
<summary>Prefer Docker, or no global install?</summary>

```sh
npx harborloop local            # same thing, without installing the command
harbor local --docker           # run the app in Docker instead (about 700 MB, once)
```

With `--docker`, the app runs from `ghcr.io/gethrbr/harbor-local` with
Postgres 17 beside it, both published on `127.0.0.1` only and restarted by
Docker after a reboot.

</details>

## What a session looks like

You ask your agent for something. Before it answers, Harbor sends it the rules
that fit, for example:

```
#3  This repo uses pnpm. Never run npm install here.
#7  The API runs on port 4100; the web app proxies /v1 to it.
```

The agent works with them, and ends its answer with the rules it used:

```
harbor-applied: #3
```

Harbor prints a one-line receipt under the answer (`Harbor: your agent used 1
rule`), so you always know when it helped. When nothing fits, it sends nothing:
no padding, no "top 5 memories" stuffed into every prompt.

When the session ends, anything new the agent learned (a fix, a convention, a
trap) waits for you in `harbor review`.

## How it works

```
 your agent (Claude Code, Codex, Cursor, Copilot)
   │
   │  hooks: before a prompt, before a tool call, at the end of a session
   ▼
 harbor CLI hooks ── redact secrets ──▶  Harbor app on 127.0.0.1:4100
                                          │
                                          ├─ API       rules, review, guardrails
                                          ├─ /mcp      tools your agent can call
                                          ├─ web app   harbor ui
                                          ├─ search    keyword + MiniLM embeddings, local
                                          └─ Postgres  embedded, on this machine
```

**Recall, before every prompt.** The prompt hook sends the prompt (secrets
redacted first) to the app. The app searches your rules two ways, by meaning
(the `all-MiniLM-L6-v2` embedding model, run locally) and by keyword, and merges
the two lists with reciprocal rank fusion. A rule must clear a similarity bar to
be sent at all, which is why an off-topic prompt gets nothing. The first prompt
of a session gets the full set that fits; later prompts get only what is new
when the topic shifts. Rules you pin as always-on ride along every time.

**It never blocks your agent.** The lookup has a short deadline (about 6
seconds on the first prompt, less after). If Harbor is slow or stopped, the
hook sends nothing and your prompt goes through as if Harbor were not there.

**Capture, at the end of a session.** On the first stop of a real working
session, Harbor asks the agent once to record what it learned with the
`harbor_record_learning` tool. Before a new rule is saved, Harbor shows the
agent the rules it sits next to and asks: is this the same, narrower, new, or
does it reverse one? A repeat strengthens the old rule instead of making a
copy. A reversal goes to you for review, so a rule is never silently
overwritten. Your personal preferences stay yours and skip review.

**Guardrails, before a tool call.** A guardrail matches a shell command, a file
an agent is about to write, or an MCP tool call. Each one runs in one of three
modes:

| Mode | What happens |
|---|---|
| observe | counts how often it would have fired; says nothing (the default) |
| hold | pauses for your approval (Claude Code) or refuses with a code |
| block | refuses, with the reason you wrote |

When a refusal is wrong for this one case, `harbor allow-once <code> --because
"<why>"` lets that exact command run once, and your reason is kept. The agent
cannot run it for itself. Guardrails are a seatbelt, not a security boundary.

**In the background.** While the app runs, it tidies your knowledge on a timer:
hourly it labels new rules with the files and actions they apply to; nightly
it merges duplicate proposals, settles conflicts and repairs the search index;
daily it rechecks websites you imported; weekly it lets unused rules fade, and
retires rules no agent has used if you turn that on.

## Your agents

`harbor local` (and `harbor init --local`) finds the agents on this machine and wires
each one. Nothing else in their settings is touched, and `harbor uninstall`
takes it all back out.

| Agent | Where Harbor writes | Hooks |
|---|---|---|
| Claude Code | `~/.claude/settings.json`, MCP in `~/.claude.json` | prompt recall, subagent recall, tool context, guardrails, capture, session report |
| Codex | `~/.codex/hooks.json`, MCP in `~/.codex/config.toml` | prompt recall, subagent recall, tool context, guardrails, capture, after compaction |
| Cursor | `~/.cursor/hooks.json`, MCP in `~/.cursor/mcp.json` | session and prompt recall, tool context, guardrails (shell and MCP), capture, before compaction |
| GitHub Copilot CLI | `~/.copilot/hooks/harbor.json`, MCP in `~/.copilot/mcp-config.json` | prompt recall, subagent recall, tool context, guardrails, capture |

Pick agents with `--codex`, `--cursor`, `--copilot` (or `--no-...`). In VS
Code, start the `harbor` MCP server once: **MCP: List Servers**, harbor,
**Start Server**.

**Turn it on in another repo:**

```sh
cd ~/code/another-repo
harbor bind
```

Harbor stays off in every repo you do not bind. A repo with no git remote
works too, as long as it has a first commit. `harbor off` pauses a repo
(`--capture` keeps recall on and stops only capture); `harbor on` resumes.

## The `harbor` command

Everything the web app does day to day, you can do from the terminal.

| Command | What it does |
|---|---|
| `harbor review` | what waits for your approval, one at a time (`--list`, `approve --all`) |
| `harbor rules` | the rules your agents get (`search`, `add`, `edit`, `rm`, `restore`) |
| `harbor spaces` | your Spaces, to keep one project's rules apart from another's |
| `harbor howtos` | step-by-step how-tos your agents saved, with every version (`show`, `revert`) |
| `harbor guardrails` | what stops an agent, and how often each one caught something (`mode <id> observe\|hold\|block`) |
| `harbor check "<cmd>"` | which guardrail would stop this command; runs nothing |
| `harbor guardrail test` | how often each guardrail would have fired over your agents' history |
| `harbor handoffs` | notes one session left for the next |
| `harbor home` | the numbers: sessions helped, rules sent, catches (`--days 7\|30\|90`) |
| `harbor context` | what Harbor and your other tools add to every turn |
| `harbor scan` | your agents and the MCP servers each can reach; sends nothing |
| `harbor settings` | how Harbor learns: capture mode, learning from corrections, retiring unused rules |
| `harbor doctor` | is it actually working? Every part, with the fix |
| `harbor status` | this repo, from local files only |
| `harbor ui` | open the web app, signed in |
| `harbor update` | the latest release, hooks included |
| `harbor local stop` | stop the app until you run `harbor local` again |
| `harbor uninstall` | take Harbor out of your agents and this machine |

`harbor help` lists every command and flag.

## MCP tools

Besides the hooks, your agents get an MCP server at
`http://localhost:4100/mcp` with five tools:

| Tool | What it does |
|---|---|
| `harbor_get_knowledge` | search your rules and memories for the task at hand, or open a how-to |
| `harbor_record_learning` | save a convention, pattern, gotcha or preference it learned |
| `harbor_revoke_learning` | take back a learning it recorded |
| `harbor_save_how_to` | save the numbered steps of a job it will do again; versions are kept |
| `harbor_handoff` | leave a note for the next session, or pick one up |

## Why not just CLAUDE.md?

Keep it. Harbor reads your CLAUDE.md and AGENTS.md in as rules. The difference:

| | A rules file | Harbor |
|---|---|---|
| What the agent gets | the whole file, every session | the few rules that fit this prompt |
| How it grows | when you edit it | from what your agents ran into, once you approve |
| Repeats and contradictions | pile up | caught before they are saved |
| Several agents | one file per tool, drifting apart | the same rules for every agent |
| Did it help? | you cannot tell | the agent names the rules it used |
| Stopping a bad command | not its job | guardrails, with a reason on record |

## Privacy

Nothing leaves your machine unless you ask for it.

- The app, its Postgres database and its search model run locally. Everything
  listens on `127.0.0.1`, and the app refuses any other host name and any
  caller without this machine's sign-in.
- The hooks redact secrets (API keys, tokens, private keys, passwords in URLs
  and more) before a prompt reaches the app.
- Names and email addresses are masked in everything Harbor hands an agent.
- No telemetry. The local edition reports nothing to anyone.

The network calls it does make: npm (or ghcr.io with `--docker`) when you
install or update, a daily check for a newer `harborloop`, the daily recheck of
any website you imported, and OpenAI or Anthropic only if you add a key.

## Configuration

Harbor keeps its settings in `~/.harbor/local/harbor.env` (with `--docker`,
`~/.harbor-local/harbor.env`). After an edit, run `harbor local` again.

| Setting | What it does |
|---|---|
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | optional. Turn on drafts from uploaded documents and rules read from your corrections. Set them with `harbor local keys` |
| `HARBOR_BACKGROUND_JOBS=off` | stop the background jobs and keep the app running |
| `HARBOR_LOCAL_PORT` | run a second install on another port (1024 to 65535) |
| `KG_COSINE_FLOOR` | how close a rule must be to the prompt to be sent (0.32 by default) |

These are the settings Harbor supports. The server reads other variables too
(most start with `KG_`); they tune recall internally and can change or go away
in any release.

`harbor settings` changes how Harbor learns: whether captures wait for review or
go live, whether it learns from your corrections, how many characters a lookup
may send, and whether unused rules retire.

**Where your data lives:** `~/.harbor/local` (the database, settings and log)
and `~/.harbor/server` (the app). With `--docker`, in Docker volumes and
`~/.harbor-local`.

## Troubleshooting

Start with `harbor doctor`. It checks the app, the sign-in, each agent's hooks
and MCP entry, this repo, recall delivery and guardrails, and prints the fix
for whatever is broken.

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

`harbor uninstall` takes Harbor's hooks and MCP entries out of every agent and
signs this machine out. It keeps the app and your rules in `~/.harbor/local`,
so you can come back with `harbor local`. To delete those too, run
`harbor local stop` and then remove `~/.harbor`.

## Requirements

- macOS or Linux. Windows is not supported yet.
- Node 22.12 or newer.
- At least one of Claude Code, Codex, Cursor or GitHub Copilot.
- For `--docker`: Docker Desktop with Compose.

## Build from source

```sh
git clone https://github.com/gethrbr/harborloop.git
cd harborloop
npm ci
scripts/local/harbor-local.sh setup
```

builds the app's image from this checkout and starts it
(`scripts/local/harbor-local.sh up | down | logs | status`).

| Folder | What it is |
|---|---|
| `packages/cli` | `harborloop`: the `harbor` command and the hooks your agents run |
| `packages/backend` | the API: recall, capture, review, guardrails, background jobs |
| `packages/mcp-server` | the MCP server your agents call |
| `packages/frontend` | the web app |
| `packages/ai` | embeddings, model providers, secret and PII masking |

## Hosted Harbor

A hosted version runs at [gethrbr.com](https://gethrbr.com). This repo is the
core it is built on. The `harbor` command in this repo talks only to the Harbor
app on your machine.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md),
and [SECURITY.md](SECURITY.md) to report a vulnerability privately. Harbor is
MIT licensed.
