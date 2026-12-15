<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/harbor-lockup-dark.svg">
    <img alt="Harbor" src="docs/images/harbor-lockup-light.svg" width="320">
  </picture>
</p>

<p align="center">Your coding agents in one app, with one memory they all share.</p>

<p align="center">
  <a href="https://github.com/gethrbr/harbor/stargazers"><img src="https://img.shields.io/github/stars/gethrbr/harbor?style=flat&label=stars" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/harborloop"><img src="https://img.shields.io/npm/v/harborloop?label=npm" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/gethrbr/harbor" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="docs/guide.md">Guide</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/privacy.md">Privacy</a> ·
  <a href="docs/faq.md">FAQ</a>
</p>

<p align="center">
  <img src="docs/images/code-hero.png" alt="Harbor Code: one chat in shop-api that started on Codex, which added rate limiting to checkout, and carried on in Claude Code, which wrote the test and reports tests 20 passed, typecheck and lint clean, using vitest as the shop-api rule asks. On the right, the rules Claude Code gets here, among them Use vitest, never jest, and its skills.." width="100%">
</p>

Harbor Code runs the coding agents on your machine in one app, and gives them one memory. Correct
Claude Code once, and Codex follows the same rule in its next chat.

Guardrails stop `git push --force`, `rm -r` and `git reset --hard` before they run, in every agent.
And on 122 pull requests merged in 15 public repos, Harbor served the rule the agent needed more
often than mem0, basic-memory and claude-mem ([benchmark](#benchmark)).

It works with Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and OpenCode. If an agent is
set up on your computer, Harbor connects it.

<p align="center">
  <img src="docs/images/agents/claude-code.svg" width="22" alt="Claude Code">&nbsp;&nbsp;
  <img src="docs/images/agents/codex.svg" width="22" alt="Codex">&nbsp;&nbsp;
  <img src="docs/images/agents/cursor.svg" width="22" alt="Cursor">&nbsp;&nbsp;
  <img src="docs/images/agents/copilot.svg" width="22" alt="GitHub Copilot">&nbsp;&nbsp;
  <img src="docs/images/agents/gemini-cli.svg" width="22" alt="Gemini CLI">&nbsp;&nbsp;
  <img src="docs/images/agents/opencode.svg" width="22" alt="OpenCode">
</p>

## What you get

- **One memory for all of them.** A rule you teach one agent reaches the others, and what an agent
  learns in a session waits for you to keep or drop.
- **Your agents in one place.** Every chat on this computer in one list, whether you started it in
  Harbor or in a terminal. Start a new one with any agent and model.
- **Switch agents mid-chat.** Out of credits, or want Codex's take? Move the chat to another agent,
  and the chat so far and the rules come along. When an agent hits its usage limit mid-step, Harbor
  moves the chat to the next agent in your order (Settings, Chats), or asks you first.
- **Guardrails.** `git push --force`, `rm -r`, `git reset --hard`: Harbor stops them before they
  run, in every agent, with the reason you wrote.
- **Rules that agree.** Harbor finds the rules files, memories and skills your agents read, and
  points out the ones that repeat, disagree or reach only some agents, with one fix and an Undo each.
- **Git built in.** A worktree per chat, the diff of every turn, then commit, push and a pull
  request with its checks.
- **Your subscriptions, your machine.** Harbor drives the agents you are already signed in to. It
  listens on `127.0.0.1` only, with no account and no AI key.
- **Open.** MIT licensed.

<p align="center">
  <img src="docs/images/cards/switch.png" alt="Switch agents mid-chat: one chat that started on Codex, which added the rate limit, and carried on in Claude Code, which wrote the test." width="49%">
  <img src="docs/images/cards/guardrails.png" alt="Guardrails in every agent: terraform apply, git push --force, prisma migrate reset and git reset --hard are blocked, each with its reason." width="49%">
</p>

<p align="center">
  <img src="docs/images/cards/agents.png" alt="Any agent, any model: a new chat with the agent tabs for Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode, and the Fable, Opus and Sonnet models." width="49%">
  <img src="docs/images/cards/diff.png" alt="Review, then commit: the Changes panel beside the chat, with checkout.ts changed +9 -1 and the rate limit in the diff." width="49%">
</p>

<p align="center">
  <img src="docs/images/cards/fix.png" alt="Fix your rules once: Claude Code reads 7 of 12 rules and Codex 3, with fixes such as making Claude Code read AGENTS.md." width="49%">
  <img src="docs/images/cards/blocked.png" alt="Your blocked commands: git branch -D and npm publish held, terraform apply and git push --force blocked, each with why it is stopped." width="49%">
</p>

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

## How it works

1. **`harbor local` connects your agents.** Each one gets Harbor's hooks and an MCP server in its
   own settings, and Harbor brings in the rules your repos already wrote (CLAUDE.md, AGENTS.md,
   Cursor rules) for you to approve.
2. **Before each prompt, the agent gets the rules that fit.** Harbor hands it the few rules that
   fit the task, and nothing when none does, so a rule taught in one agent reaches all of them.
3. **Before each command, the guardrails check it.** A blocked command never runs, a held one
   asks you first, and the agent is told why.
4. **When a session ends, what it learned waits for you.** Keep it and every agent gets it next
   time, or drop it.

More in [How it works](docs/how-it-works.md).

## Benchmark

<p align="center">
  <img src="docs/images/bench-public-repos.svg" alt="Harbor against mem0, basic-memory, claude-mem and keyword search on 122 merged pull requests from 15 public repos. Harbor finds a needed rule on 48 of 117, mem0 44, basic-memory 43, claude-mem 41, BM25 40." width="860">
</p>

Does the agent get the rule it needs, and only that? We tested it on the real rule files of 15
public repos (axios, deno, angular, vllm, uv and more) and 122 pull requests people merged after
those rules existed, frozen before any system ran.

| System | Found a needed rule | Relevant share of what it served | Quiet when no rule applied |
|---|---|---|---|
| **Harbor** | **48 / 117** | **37%** | **2 / 5** |
| mem0 | 44 / 117 | 33% | 0 / 5 |
| basic-memory | 43 / 117 | 30% | 0 / 5 |
| claude-mem | 41 / 117 | 30% | 0 / 5 |
| Keyword search (BM25) | 40 / 117 | 28% | 0 / 5 |

Harbor leads this held-out set. On the two sets it was tuned on, it ties mem0 on one and is fourth
on the other; [all three sets and how to rerun them](docs/how-it-works.md#benchmark).

## Every page is also a command

The app is a view of the `harbor` command, with the same code behind both.

| In the app | In the terminal |
|---|---|
| Threads | `harbor threads` |
| To fix | `harbor fix` |
| Rules files | `harbor instructions` |
| Agent memory | `harbor memory` |
| Skills | `harbor skills` |
| Blocked commands | `harbor blocked`, `harbor check "<cmd>"` |
| Changes | `harbor changes`, `harbor restore` |

All of them in the [Guide](docs/guide.md#the-harbor-command).

## What Harbor sends

Two anonymous counts, and nothing else.

**Once per machine: an install count.** The first time Harbor is set up on a computer
(`harbor local`, `harbor init` or the desktop app), it sends one event and says so. Download
numbers cannot tell us how many people installed Harbor, because mirrors and scanners fetch every
package thousands of times. The event has exactly these fields and no id, so it cannot be tied to
you or to any later event:

| Field | Example | What it is |
|---|---|---|
| `version` | `0.8.14` | the Harbor version |
| `os`, `arch` | `darwin`, `arm64` | the operating system and processor type, nothing more |
| `via` | `init` | `init` for a new setup, `daily` for a machine set up before this count existed |
| `agents` | `["claude", "codex"]` | which coding agents have Harbor connected |

It is sent once. If it cannot reach PostHog, the next run tries again. Once it lands, the date is
kept in `~/.harbor/install-count.json` and it is never sent again. CI and test runs never send it.

**Weekly, only if you say yes: a usage count.** `harbor local` and the desktop app ask once:
"Send an anonymous weekly count to help Harbor? (y/N)". The answer is No unless you type y. It
tells us how many people keep using Harbor.

If you said yes, the daily job sends one line, at most once a week, with exactly these fields:

| Field | Example | What it is |
|---|---|---|
| `id` | `3b0f8c1e-…` | a random id made on your computer when you said yes. Nothing about the machine goes into it, and turning the count off deletes it |
| `version` | `0.7.0` | the Harbor version |
| `os`, `arch` | `darwin`, `arm64` | the operating system and processor type, nothing more |
| `agents` | `["claude", "codex"]` | which coding agents have Harbor connected |
| `sessions_helped` | `12` | how many sessions Harbor gave its rules to in the last 7 days |

Neither count sends a host name, user name, paths, repo names, prompts, rules or email. Each
goes to PostHog as one event with no person profile and no location lookup, and the project drops
IP addresses from both.

- `harbor telemetry status` prints the exact line it would send next, and when.
- `harbor telemetry off` turns it off; `harbor telemetry on` turns it on. The app has the same
  switch in Settings, Coding agents.
- `HARBOR_TELEMETRY=0` or `DO_NOT_TRACK=1` turns both counts off on that machine, whatever you
  answered (`DO_NOT_TRACK=1` also stops the daily update check).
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
