<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/harbor-lockup-dark.svg">
    <img alt="Harbor" src="docs/images/harbor-lockup-light.svg" width="320">
  </picture>
</p>

<p align="center">Your coding agents in one app, with one memory they all share.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="docs/guide.md">Guide</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/privacy.md">Privacy</a> ·
  <a href="docs/faq.md">FAQ</a>
</p>

<p align="center">
  <img src="docs/images/code-hero.png" alt="Harbor Code: one chat in shop-api that started on Codex, which added rate limiting to checkout, and carried on in Claude Code, which wrote the test and reports tests 20 passed, typecheck and lint clean, using vitest as the shop-api rule asks. On the right, the six guardrails on here, such as git push --force blocked and npm publish held. In front, the Hand off menu: carry on in Claude Code, Codex, Cursor, Copilot, Gemini CLI or OpenCode." width="100%">
</p>

Harbor Code runs the coding agents on your machine in one app, and gives them one memory. Correct
Claude Code once, and Codex follows the same rule in its next chat.

It works with Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and OpenCode. If an agent is
set up on your computer, Harbor connects it.

## What you get

- **One memory for all of them.** A rule you teach one agent reaches the others, and what an agent
  learns in a session waits for you to keep or drop.
- **Your agents in one place.** Every chat on this computer in one list, whether you started it in
  Harbor or in a terminal. Start a new one with any agent and model.
- **Switch agents mid-chat.** Out of credits, or want Codex's take? Move the chat to another agent,
  and the chat so far and the rules come along.
- **Guardrails.** `git push --force`, `rm -r`, `git reset --hard`: Harbor stops them before they
  run, in every agent, with the reason you wrote.
- **Rules that agree.** Harbor finds the rules files, memories and skills your agents read, and
  points out the ones that repeat, disagree or reach only some agents, with one fix and an Undo each.
- **Git built in.** A worktree per chat, the diff of every turn, then commit, push and a pull
  request with its checks.
- **Your subscriptions, your machine.** Harbor drives the agents you are already signed in to. It
  listens on `127.0.0.1` only, with no account and no AI key.
- **Open.** MIT licensed.

<table>
  <tr>
    <td width="50%"><img src="docs/images/code-agents.png" alt="A new chat: the agent tabs for Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode, and Claude Code's models, with the folder, effort and Look only beside the message." width="100%"></td>
    <td width="50%"><img src="docs/images/code-changes.png" alt="The Changes tab beside the chat: src/routes/checkout.ts, +9 -1, the rate limit added in the diff, and a Commit 1 file button." width="100%"></td>
  </tr>
  <tr>
    <td align="center">Pick the agent and the model for each chat.</td>
    <td align="center">Read the diff and commit, without leaving the chat.</td>
  </tr>
</table>

## Install

You need Node 22.12 or newer, and at least one coding agent that is installed and signed in.

```sh
npm install -g harborloop
harbor local     # installs Harbor, starts it and connects your agents
harbor app       # opens Harbor Code (macOS)
```

To try it without a global install, run `npx harborloop local`. `harbor ui` opens the same app in
your browser, and `harbor doctor` checks every part and names the fix for anything broken.

`harbor local` installs the app once (a few hundred MB), starts it with its own Postgres on
`127.0.0.1:4100`, connects the agents it finds, and turns Harbor on in the repo you are in. To run
it in Docker instead, use `harbor local --docker`.

## What Harbor sends

Nothing, unless you say yes. `harbor local` and the desktop app ask once: "Send an anonymous weekly
count to help Harbor? (y/N)". The answer is No unless you type y. It tells us how many people use
Harbor, which download numbers cannot.

If you said yes, the daily job sends one line, at most once a week, with exactly these fields:

| Field | Example | What it is |
|---|---|---|
| `id` | `3b0f8c1e-…` | a random id made on your computer when you said yes. Nothing about the machine goes into it, and turning the count off deletes it |
| `version` | `0.7.0` | the Harbor version |
| `os`, `arch` | `darwin`, `arm64` | the operating system and processor type, nothing more |
| `agents` | `["claude", "codex"]` | which coding agents have Harbor connected |
| `sessions_helped` | `12` | how many sessions Harbor gave its rules to in the last 7 days |

Nothing else: no host name, user name, paths, repo names, prompts, rules or email. It goes to
PostHog as one event with no person profile and no location lookup, and the project is set to
discard IP addresses.

- `harbor telemetry status` prints the exact line it would send next, and when.
- `harbor telemetry off` turns it off; `harbor telemetry on` turns it on. The app has the same
  switch in Settings, Coding agents.
- `HARBOR_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off on that machine whatever you answered
  (`DO_NOT_TRACK=1` also stops the daily update check).
- The answer is kept in `~/.harbor/telemetry.json`. CI, tests and runs with no terminal never ask
  and never send.

**What stays on your computer:** your prompts, your code, your rules and the database. The hooks
redact secrets (API keys, tokens, private keys, passwords in URLs and more) before a prompt even
reaches the local app, and names and email addresses are masked in everything Harbor hands an agent.
The app refuses a request addressed to any host name but this machine's own (`localhost`,
`127.0.0.1`), and any caller without this machine's sign-in.

## Learn more

| | |
|---|---|
| [Guide](docs/guide.md) | Harbor Code, every page of the app, the `harbor` command, MCP tools, configuration |
| [How it works](docs/how-it-works.md) | How rules reach each agent, and the benchmark against other memory tools |
| [Privacy](docs/privacy.md) | The processes, files, agent settings and network calls, and what Harbor sends |
| [FAQ](docs/faq.md) | Questions, troubleshooting, uninstall, platforms, building from source |

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), and
[SECURITY.md](SECURITY.md) to report a vulnerability privately.

## License

[MIT](LICENSE)
