# harborloop

Memory and guardrails for AI coding agents, running on your machine. Harbor
gives Claude Code, Codex, Cursor and GitHub Copilot the rules that matter for
the task at hand, learns new ones from your sessions, and stops the commands
you never want run. Open source, MIT.

```sh
npm install -g harborloop
harbor local
```

`harbor local` installs the Harbor app on this machine, starts it with its own
Postgres on `127.0.0.1:4100`, connects every coding agent it finds, and turns
Harbor on in the repo you are standing in. Then open a new agent session and
work as usual. `harbor doctor` checks every part and prints the fix for
anything broken.

No global install: `npx harborloop local`. Prefer Docker: `harbor local --docker`.
The app needs Node 22.12 or newer.

## What it does

- Recall. Before each prompt, a hook asks the local app for the rules and
  memories that fit it and adds them to the agent's context. If the app is
  slow or down, the prompt goes through untouched.
- Capture. At the end of a session the agent is asked once to record what it
  learned. New rules wait for your approval in `harbor review`, unless
  `harbor settings` says otherwise.
- Guardrails. A rule can watch, hold or block a command before the agent runs
  it. `harbor check "<cmd>"` shows which rule would stop it.
- MCP. Each agent also gets an MCP server with five tools: get knowledge,
  record a learning, take one back, save a how-to, and leave a handoff note.

## Commands

| Command | What it does |
|---|---|
| `harbor local` | install, start and connect the app on this machine |
| `harbor local stop` | stop the app until you run `harbor local` again |
| `harbor local keys` | add an AI provider key (optional) |
| `harbor doctor` | is it working? Every part, with the fix |
| `harbor status` | this repo, from local files only |
| `harbor review` | what waits for your approval (`approve`, `dismiss`, `edit <id> "<text>"`, `keep`, `confirm`) |
| `harbor rules` | the rules your agents get (`search`, `add`, `edit`, `rm`, `restore`, `move <id> to <Space>`) |
| `harbor instructions` | every rule in your agents' rules files (`edit`, `rm`, `move`, `give`, `shared`, `who`) |
| `harbor plugins` | Claude Code's plugins, on or off, with Undo in History |
| `harbor spaces` | keep one project's rules apart from another's |
| `harbor howtos` | step-by-step how-tos your agents saved |
| `harbor guardrails` | what stops an agent (`mode <id> observe\|hold\|block`, `add "<command>"`, `add from <id>`, `edit`, `library`, `suggestions`, `servers`, `draft`, `draft "<words>"`, `from-rule <id>`) |
| `harbor check "<cmd>"` | which guardrail would stop this command; runs nothing |
| `harbor handoffs` | notes one session left for the next |
| `harbor threads` | each agent session on this machine: its last prompts and reply, and what Harbor sent it; reads only |
| `harbor thread <id>` | one thread's whole chat, and when Harbor's memory reached it; reads only |
| `harbor context` | what Harbor and your other tools add to every turn (`--agent <id>`) |
| `harbor scan` | your agents and the MCP servers each can reach; sends nothing |
| `harbor off` / `harbor on` | pause or resume this repo (`--capture` keeps recall, `--global` for the machine) |
| `harbor ui` | open the web app, signed in |
| `harbor update` | the latest release, hooks included |
| `harbor uninstall` | take Harbor out of your agents and this machine |

`harbor help` lists every command and flag.

## What it writes

```
~/.harbor/local/                the app's database and your rules
~/.harbor/server/               the app's code
~/.harbor/auth.json             this machine's sign-in (0600)
~/.harbor/synced-origins.json   which repos are on, and what is paused
~/.harbor/bin/*.mjs             the hook scripts
```

Then one entry per agent you have, merged into its own config so your other
MCP servers and hooks stay as they were:

```
~/.claude.json, ~/.claude/settings.json        Claude Code: MCP entry, hooks
~/.codex/config.toml, ~/.codex/hooks.json      Codex: MCP entry, hooks
~/.cursor/mcp.json, ~/.cursor/hooks.json       Cursor: MCP entry, hooks
~/.copilot/mcp-config.json, ~/.copilot/hooks/  GitHub Copilot: MCP entry, hooks
```

Cursor gets its rules when a session opens and on every edit, since its prompt
event cannot add context. `harbor uninstall` takes all of it back out and keeps
`~/.harbor/local`, your database, until you delete it yourself.

## Guardrails your agent cannot switch off

Every way to switch a guardrail off is a file in `~/.harbor`, and your agent
runs as you. The hook refuses the agent's own `harbor off` and `harbor
allow-once`, but the boundary that holds is the agent's sandbox, told to refuse
writes to `~/.harbor`. For Claude Code, merge into `~/.claude/settings.json`:

```json
{
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "filesystem": { "denyWrite": ["~/.harbor"] }
  },
  "permissions": { "deny": ["Edit(~/.harbor/**)"] }
}
```

For Codex, set `sandbox_mode = "workspace-write"` in `~/.codex/config.toml` and
keep `~/.harbor` out of `writable_roots`. `harbor doctor` checks both.

## Harbor cloud

This CLI talks only to the Harbor app on your machine. Harbor cloud, at
[gethrbr.com](https://gethrbr.com), adds shared workspaces, connectors to the
tools you already use and cloud agents, and has its own CLI.

## Source

[github.com/gethrbr/harbor](https://github.com/gethrbr/harbor). Issues
and pull requests are welcome there.
