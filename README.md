<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/harbor-lockup-dark.svg">
    <img alt="Harbor" src="docs/images/harbor-lockup-light.svg" width="320">
  </picture>
</p>

<h3 align="center">Every coding agent in one app, with one memory they all share.</h3>

<p align="center">
  Chat with Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode in one window, and switch agents mid-chat.<br>
  Harbor shows every rule they read, fixes it once for all of them, and stops the commands you never want run.<br>
  Free and open source. Runs on your computer. No account.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/harborloop"><img src="https://img.shields.io/npm/v/harborloop" alt="npm version"></a>
  <a href="https://github.com/gethrbr/harbor/actions/workflows/ci.yml"><img src="https://github.com/gethrbr/harbor/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.bestpractices.dev/projects/18026"><img src="https://www.bestpractices.dev/projects/18026/badge" alt="OpenSSF Best Practices"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/gethrbr/harbor"><img src="https://api.scorecard.dev/projects/github.com/gethrbr/harbor/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-22.12%2B-brightgreen" alt="Node 22.12 or newer">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#harbor-code">Harbor Code</a> ·
  <a href="#the-harbor-app">The app</a> ·
  <a href="#every-page-is-also-a-command">Commands</a> ·
  <a href="#benchmark">Benchmark</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#what-runs-on-your-computer">Privacy</a> ·
  <a href="#faq">FAQ</a>
</p>

```sh
npm install -g harborloop
harbor local     # start Harbor on this machine and connect your agents
harbor app       # get the desktop app (macOS)
```

<p align="center">
  <img src="docs/images/hero.png" alt="Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode, each linked into one Harbor window. It shows the To fix page with 19 things to fix: a tile per agent with how many of the 117 rules it reads, then the worst first: agents ran terraform apply twice though a rule forbids it; 50 mobile-app rules reach only Claude Code and Cursor; the same rule is written twice; the sentry-triage plugin adds about a page to every message; one skill is never used. Each has one short fix and a Skip." width="900">
</p>
<p align="center"><sub>Made from sample data.</sub></p>

## Why Harbor

You use more than one coding agent, and each one reads its own file: CLAUDE.md, AGENTS.md,
GEMINI.md, Cursor rules, Copilot instructions. They drift apart. A rule you wrote for Claude Code
never reaches Codex. The same rule sits in three files and says three slightly different things.
Your agent works out that this repo uses pnpm, then the session ends and it forgets.

Harbor puts all of it in one place:

- **Run every agent from one app.** Harbor Code lists every agent chat on your computer, starts
  new ones with any agent, and moves a chat from one agent to another without losing it
  ([Harbor Code](#harbor-code)).
- **See every rule your agents read.** Harbor finds the rules files, memories and skills on your
  computer and shows which agent reads which, side by side.
- **Fix it once, for every agent.** It points out the rules that repeat, disagree, go out of date or
  reach only some agents, with one named fix each. You see the change before a file is touched,
  the whole previous file is kept, and every change has an Undo.
- **Stop the commands you never want run.** `git push --force`, `rm -r`, `git reset --hard`: Harbor
  stops them before they run, in every agent, with the reason you wrote.
- **Remember what your agents learn.** Before each prompt, Harbor hands the agent the few rules that
  fit the task, and nothing when none does. When a session ends, what the agent learned waits for
  you to keep or drop.

Everything runs on your computer and listens on `127.0.0.1` only. No account, no AI key. The one
count it can send is off unless you say yes ([What Harbor sends](#what-harbor-sends)).

### Works with

| <img src="docs/images/agents/claude-code.svg" width="20" alt=""><br>Claude Code | <img src="docs/images/agents/codex.svg" width="20" alt=""><br>Codex | <img src="docs/images/agents/cursor.svg" width="20" alt=""><br>Cursor | <img src="docs/images/agents/copilot.svg" width="20" alt=""><br>GitHub Copilot | <img src="docs/images/agents/gemini-cli.svg" width="20" alt=""><br>Gemini CLI | <img src="docs/images/agents/opencode.svg" width="20" alt=""><br>OpenCode |
|:---:|:---:|:---:|:---:|:---:|:---:|

Each one gets the same rules, guardrails and memory through its own hooks and an MCP server
([what Harbor edits](#agent-settings-it-edits)).

## Install

```sh
npm install -g harborloop
harbor local
```

Or `npx harborloop local`, with no global install. `harbor local` does four things:

1. installs the Harbor app on this machine (a few hundred MB, once),
2. starts it, with its own Postgres, on `127.0.0.1:4100`,
3. connects every coding agent it finds (hooks and an MCP server),
4. turns Harbor on in the repo you are standing in, and offers to bring in the rules your repo
   already wrote (CLAUDE.md, AGENTS.md) for you to approve.

Then open a new session in your agent and work as usual. To check on it:

```sh
harbor doctor    # every part checked, with the fix for anything broken
harbor app       # the desktop app (macOS)
harbor ui        # the same app in your browser, signed in
```

<details>
<summary>Prefer Docker?</summary>

```sh
harbor local --docker           # run the app in Docker instead (about 700 MB, once)
```

With `--docker`, the app runs from `ghcr.io/gethrbr/harbor-local` with Postgres 17 beside it. The app
is published on `127.0.0.1:4100` only, Postgres is published nowhere, and Docker restarts both after a
reboot.

</details>

## Harbor Code

Harbor Code is the Threads page of the Harbor app: your coding agents' chats, in one window, with
Harbor's memory in every one of them.

- **Every chat on this computer.** Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode
  chats in one list, newest first, whether you started them in Harbor or in a terminal. Open one
  to read it in full, with the tools the agent used and the files it changed.
- **Start a chat with any agent.** Pick the agent, the model, the effort and the folder, and how
  much it may do on its own: Look only, Plan first, Edit here, or Run anything. Harbor still stops
  what your rules forbid, in every mode.
- **Switch agents mid-chat.** Out of Claude credits, or want Codex's take? Move the chat to another
  agent. The new agent gets the chat so far and the same rules, so it carries on where the last one
  stopped. Or ask a second agent for a second opinion without leaving the chat.
- **Approve from the chat.** When Claude Code asks to run a command or write a file, the question
  shows as a card in the chat, with Allow once, Allow for this chat, or Deny.
- **See what Harbor gave it.** Each reply shows which of your rules the agent got, and a rule you
  write in the chat reaches every agent from then on.
- **Work like you would in the terminal.** Worktrees for a chat of its own, the diff of every turn,
  a terminal, your project's scripts, a pull request with its checks, dictation, images, and
  messages you queue while the agent works.

```sh
harbor app       # open the app, then Threads in the sidebar
harbor threads   # the same chats in the terminal (reads only)
```

The agents run on your computer as they always do, signed in with your own accounts. Harbor starts
them and reads their chat files; it adds no AI of its own and sends nothing anywhere else.

## The Harbor app

```sh
harbor app
```

`harbor app` downloads the desktop app for this machine from this repo's release, checks it against
the release's checksums, and opens it. This release has the app for macOS (Apple silicon and Intel).
The Windows and Linux apps come in the next release; until then `harbor app` says so and downloads
nothing, and `harbor ui` opens the same pages in your browser.

> [!IMPORTANT]
> Get the app with `harbor app`, not from the releases page in a browser. The app is not notarized
> by Apple yet, so macOS blocks a copy that came through a browser and will not open it. `harbor app`
> fetches the same file without that block, and checks it first.

On first open it scans this Mac: the rules files in your repos (CLAUDE.md, AGENTS.md, Cursor rules,
Copilot instructions, GEMINI.md, `.windsurfrules`), your global CLAUDE.md, AGENTS.md and GEMINI.md,
Claude and Codex memory, skills, and the commands your agents ran in the last 30 days. It sends them
only to the Harbor app on this machine.

**Who gets what.** Every rules file down the side, every agent across the top. One look shows which
agent misses which rules.

<p align="center">
  <img src="docs/images/app-who-gets-what.png" alt="Who gets what: rules files from six projects as rows (CLAUDE.md, AGENTS.md, ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, .cursor/rules, GEMINI.md and more), the six agents as columns. Each cell says Reads it, or Misses it in amber." width="900">
</p>

**Every rule, and who gets it.** All your rules in one list, grouped by project, with each agent's
logo lit when it reads the rule. Edit a rule written in two files and both change. Give it to the
agents that miss it with one click.

<p align="center">
  <img src="docs/images/app-rule.png" alt="Rules files: 93 rules grouped by project, with a count per agent in the tabs. The open rule, Every component exports its props type by name., comes from 2 places in design-system; Claude Code, Cursor, Copilot and OpenCode get it, Codex and Gemini CLI have a Give button." width="900">
</p>

**Learnings.** What your agents learned while they worked, kept in Harbor and given to every agent.
A learning that repeats a line in a rules file is marked Written twice.

<p align="center">
  <img src="docs/images/app-learnings.png" alt="Learnings: 24 learnings for all projects, such as When logging in shop-api: use the shared logger with a request id. Each row shows where it lives, the six agent logos that get it, its cost in words and the day it was added. Four rows carry a Written twice badge." width="900">
</p>

**Manage skills.** Every skill your agents can load, where it comes from, which agents see it, and
how often it was used in the last 30 days. Turn off what you never use, one at a time or all at once.

<p align="center">
  <img src="docs/images/app-skills.png" alt="Skills: 19 skills, 1 not used in 30 days, together about 1,000 words added to every message. A Worth cleaning up group says the sentry-triage plugin's 13 skills were not used in 30 days, with Review. Below, skills such as Commit message, Pr review and Write tests, each with where it comes from, the agents that see it, its uses and an on switch." width="900">
</p>

**Every change has an Undo.** Harbor shows each change before it writes, keeps the whole previous
file, and lists every write on the Changes page with Undo and Restore.

<p align="center">
  <img src="docs/images/app-changes.png" alt="Changes: 15 changes today, from rule edits, Make Claude read AGENTS.md, Add it to MEMORY.md and a new block on npm install, each with Restore and Undo." width="900">
</p>

**Blocked commands.** Turn on the guardrails you want from a ready-made list, or write your own. "Would this be stopped?" tests a command without running it.

<p align="center">
  <img src="docs/images/app-blocked.png" alt="Blocked commands: 12 on now. npm install (from a project rule), DROP TABLE, terraform apply, prisma migrate reset, git reset --hard and git push --force are Blocking; git branch -D, docker system prune, kubectl delete, git clean -fd and npm publish are Holding, so the agent asks first. Each row says why it is stopped." width="900">
</p>
<p align="center"><sub>Made from sample data.</sub></p>

## Every page is also a command

The app is a view of the `harbor` command. Everything it does, the terminal does too, with the same
code.

| In the app | In the terminal |
|---|---|
| Threads | `harbor threads` |
| To fix | `harbor fix` (`show <n>`, `fix <n> <choice>`, `skip <n>`) |
| Rules files | `harbor instructions` (`edit`, `rm`, `move`, `give <id> to everyone`) |
| Who gets what | `harbor instructions who` |
| Agent memory | `harbor memory` |
| Skills | `harbor skills` (`on`, `off`, `move`, `rm`) |
| Blocked commands | `harbor blocked` (`mode <id> observe\|hold\|block`), `harbor check "<cmd>"` |
| Changes | `harbor changes` (`undo <id>`, `undo --last`), `harbor restore` |
| Projects | `harbor projects` |
| Spaces | `harbor spaces` |
| Home | `harbor home` |
| Settings, usage count | `harbor settings`, `harbor telemetry` |

Commands that change an agent's file show the change and ask first (`--yes` skips the question).

## Benchmark

<p align="center">
  <img src="docs/images/bench-public-repos.svg" alt="Harbor against mem0, basic-memory, claude-mem and keyword search on 122 merged pull requests from 15 public repos. Harbor finds a needed rule on 48 of 117, mem0 44, basic-memory 43, claude-mem 41, BM25 40." width="860">
</p>

Does the agent get the rule it needs, and only that? We tested it on data nobody at Harbor wrote.

- **Rules:** the real agent rule files (CLAUDE.md, AGENTS.md, .cursorrules, copilot-instructions.md)
  of 15 public repos, among them axios, deno, angular, material-ui, vllm, uv, home-assistant and
  storybook. Each repo is its own memory, split into one rule per bullet by a script: 694 rules.
- **Questions:** merged pull requests opened by people after the rule file existed. Each system is
  asked the PR title plus the first sentence of its description, about what you would type to an
  agent.
- **Answer key:** two models (gpt-4.1 and gpt-4.1-mini) read each PR's diff, blind, and named the
  rules the change had to follow. 122 PRs kept, 5 of them need no rule.
- **Frozen first:** the set and its labels were frozen before any system ran on it. No Harbor
  setting was chosen on it, and Harbor ran on it once.

| System | Found a needed rule | Found every needed rule | Relevant share of what it served | Quiet when no rule applied | Rules served per PR |
|---|---|---|---|---|---|
| **Harbor** | **48 / 117** | **17 / 117** | **37%** | **2 / 5** | 2.7 |
| mem0 | 44 / 117 | 13 / 117 | 33% | 0 / 5 | 2.9 |
| basic-memory | 43 / 117 | 12 / 117 | 30% | 0 / 5 | 3.0 |
| claude-mem | 41 / 117 | 9 / 117 | 30% | 0 / 5 | 3.0 |
| Keyword search (BM25) | 40 / 117 | 11 / 117 | 28% | 0 / 5 | 3.0 |

**All three test sets.** The table above is the held-out set, the only one frozen before anyone
ran on it. Harbor was tuned on the other two, and we show them too:

| Test set | Harbor | mem0 | basic-memory | claude-mem | BM25 |
|---|---|---|---|---|---|
| Held-out, 15 repos, never tuned on | **48 / 117** | 44 | 43 | 41 | 40 |
| First, 15 repos | **45 / 108** | **45** | 38 | 39 | 37 |
| Fresh, 15 repos | 28 / 113 | 35 | 31 | 25 | **39** |

Harbor leads the held-out set, ties mem0 on the first, and is fourth on the fresh set. That one is
our open work.

Every system ran at its defaults, on the same rules, in throwaway containers: mem0 2.2.1 (local
embeddings, no LLM step), basic-memory 1.0.0, claude-mem 17.0.2, rank-bm25 0.2.2. The rivals return
their top 3; Harbor decides how many to send, and can send none. No API with a per-call price ran while the
systems ran.

**Quiet matters as much as found.** A tool that always returns its top 3 puts three rules in front
of your agent on every prompt, relevant or not. Replayed on 2,275 real prompts from coding sessions,
Harbor stayed silent on 66% of the prompts where no rule applied. A fixed top-k tool scores 0% there
by design.

**What it does not show.**
- A rival tuned to serve more rules can pass Harbor on "found a needed rule" (claude-mem at top 4:
  51, BM25 at top 9: 49, at 5.3 rules per PR). In a search over thousands of settings per rival, none
  matched Harbor on all four columns at once.
- Every system finds fewer than half. The graders agree only partly (0.37), and many needed rules
  share almost no words or meaning with a PR title.
- Harbor's learning loop (agents naming the rules they used) is not in this test.

## What a session looks like

You ask your agent for something. Before it answers, Harbor sends it the rules that fit:

```
#3  This repo uses pnpm. Never run npm install here.
#7  The API runs on port 4100; the web app proxies /v1 to it.
```

The agent works with them, and ends its answer with the rules it used:

```
harbor-applied: #3
```

Harbor prints a one-line receipt under the answer (`Harbor: your agent used 1 rule`), so you always
know when it helped. When nothing fits, it sends nothing. When the session ends, anything new the
agent learned (a fix, a convention, a trap) waits for you in `harbor review`.

## How it works

```mermaid
flowchart LR
  subgraph machine["Your computer"]
    direction LR
    agent["Your coding agent<br/>Claude Code, Codex, Cursor, Copilot, Gemini CLI, OpenCode"]
    hooks["Harbor hooks<br/>~/.harbor/bin<br/>redact secrets, check guardrails"]
    subgraph app["Harbor app on 127.0.0.1:4100"]
      api["API and web app"]
      mcp["MCP server<br/>/mcp"]
      search["Search<br/>keywords + MiniLM embeddings"]
      db[("Postgres<br/>~/.harbor/local/postgres")]
    end
    agent -- "1. prompt, tool call, session end" --> hooks
    hooks -- "2. prompt, secrets redacted" --> api
    api --> search
    search --> db
    api -- "3. the few rules that fit, or nothing" --> hooks
    hooks -- "4. rules added to the prompt" --> agent
    agent -- "5. record what it learned" --> mcp
    mcp --> api
  end
  npm["npm registry<br/>install and update check"]
  hooks -. "once a day: is there a newer harborloop?" .-> npm
```

Your prompts, rules, code and database never leave your computer. The only outside call Harbor makes
on its own is the update check to the npm registry ([full list](#network-calls)).

**Recall, before every prompt.** The prompt hook sends the prompt (secrets redacted first) to the
app. The app searches your rules two ways, by meaning (the `all-MiniLM-L6-v2` embedding model, run
locally) and by keyword, and merges the two lists with reciprocal rank fusion. A rule must clear a
similarity bar to be sent at all, which is why an off-topic prompt gets nothing. The first prompt of
a session gets the full set that fits; later prompts get only what is new when the topic shifts.
Rules you pin as always-on ride along every time.

**It never blocks your agent.** The lookup has a short deadline (about 6 seconds on the first
prompt, less after). If Harbor is slow or stopped, the hook sends nothing and your prompt goes
through as if Harbor were not there.

**Capture, at the end of a session.** On the first stop of a real working session, Harbor asks the
agent once to record what it learned with the `harbor_record_learning` tool. Before a new rule is
saved, Harbor shows the agent the rules it sits next to and asks: is this the same, narrower, new,
or does it reverse one? A repeat strengthens the old rule instead of making a copy. A reversal goes
to you for review, so a rule is never silently overwritten.

**Guardrails, before a tool call.** A guardrail matches a shell command, a file an agent is about to
write, or an MCP tool call. The hook checks it on your machine, against a local copy of your
guardrails, before the call runs. Each guardrail runs in one of three modes:

| Mode | What happens |
|---|---|
| observe | counts how often it would have fired; says nothing (the default) |
| hold | pauses for your approval (Claude Code) or refuses with a code |
| block | refuses, with the reason you wrote |

When a refusal is wrong for this one case, `harbor allow-once <code> --because "<why>"` lets that
exact command run once, and your reason is kept. The agent cannot run it for itself. Guardrails are a
seatbelt, not a security boundary.

**In the background.** While the app runs, it tidies your knowledge on a timer: hourly it labels new
rules with the files and actions they apply to; nightly it merges duplicate proposals, settles
conflicts and repairs the search index; daily it rechecks websites you imported; weekly it lets
unused rules fade, and retires rules no agent has used if you turn that on.
`HARBOR_BACKGROUND_JOBS=off` turns all of this off.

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

## Your agents

`harbor ui` opens the same app in your browser, signed in with a one-time link. The app serves no
page until you ask.

`harbor local` (and `harbor init --local`) finds the agents on this machine and wires each one.

| Agent | Hooks it gets |
|---|---|
| Claude Code | prompt recall, subagent recall, tool context, guardrails, capture, session report |
| Codex | prompt recall, subagent recall, tool context, guardrails, capture, after compaction |
| Cursor | session and prompt recall, tool context, guardrails (shell and MCP), capture, before compaction |
| GitHub Copilot CLI | prompt recall, subagent recall, tool context, guardrails, capture |
| Gemini CLI | session and prompt recall, tool context, guardrails, capture, before compaction, session report |
| OpenCode | prompt recall, tool context, guardrails, capture, before compaction |

Pick agents with `--codex`, `--cursor`, `--copilot`, `--gemini`, `--opencode` (or `--no-...`). In VS Code, start the `harbor`
MCP server once: **MCP: List Servers**, harbor, **Start Server**.

**Turn it on in another repo:**

```sh
cd ~/code/another-repo
harbor bind
```

Harbor stays off in every repo you do not bind. A repo with no git remote works too, as long as it
has a first commit. `harbor off` pauses a repo (`--capture` keeps recall on and stops only capture);
`harbor on` resumes.

## The `harbor` command

Everything the web app does day to day, you can do from the terminal.

| Command | What it does |
|---|---|
| `harbor review` | what waits for your approval, one at a time: proposals, draft rules and memories, agents' how-to edits (`--list`, `approve --all`, `dismiss`, `edit <id> "<text>"`, `keep`, `confirm`) |
| `harbor rules` | the rules your agents get (`search`, `add`, `edit`, `rm`, `restore`, `move <id> to <Space>`) |
| `harbor instructions` | every rule in your agents' rules files, who reads each (`edit`, `rm`, `move`, `give`; `shared` and `shared fix <n>` for rules repeated across files, `who` for which agents miss what) |
| `harbor plugins` | Claude Code's plugins, on or off, with Undo in History |
| `harbor spaces` | your Spaces, to keep one project's rules apart from another's |
| `harbor howtos` | step-by-step how-tos your agents saved, with every version (`show`, `revert`) |
| `harbor guardrails` | what stops an agent, and how often each one caught something (`mode <id> observe\|hold\|block`); add one by hand, from the library or from the suggestions (`add`), draft them from your rules, your words or one rule (`draft`, `draft "<words>"`, `from-rule <id>`), and keep the approved MCP servers list (`servers`) |
| `harbor check "<cmd>"` | which guardrail would stop this command; runs nothing |
| `harbor guardrail test` | how often each guardrail would have fired over your agents' history |
| `harbor handoffs` | notes one session left for the next |
| `harbor threads` | each agent session on this machine: its last prompts and reply, and what Harbor sent it; reads only |
| `harbor thread <id>` | one thread's whole chat, and when Harbor's memory reached it; reads only |
| `harbor home` | the numbers: sessions helped, rules sent, catches (`--days 7\|30\|90`) |
| `harbor context` | what Harbor and your other tools add to every turn (`--agent <id>`: what one agent reads, as the Tools page counts it) |
| `harbor scan` | your agents and the MCP servers each can reach; sends nothing |
| `harbor settings` | how Harbor learns: capture mode, learning from corrections, retiring unused rules |
| `harbor doctor` | is it actually working? Every part, with the fix |
| `harbor status` | this repo, from local files only |
| `harbor ui` | open the web app, signed in |
| `harbor telemetry` | the weekly anonymous usage count: `status` shows exactly what it would send, `on`, `off` |
| `harbor update` | the latest release, hooks included |
| `harbor local stop` | stop the app until you run `harbor local` again |
| `harbor uninstall` | take Harbor out of your agents and this machine |

`harbor help` lists every command and flag.

## MCP tools

Besides the hooks, your agents get an MCP server at `http://localhost:4100/mcp` with five tools:

| Tool | What it does |
|---|---|
| `harbor_get_knowledge` | search your rules and memories for the task at hand, or open a how-to |
| `harbor_record_learning` | save a convention, pattern, gotcha or preference it learned |
| `harbor_revoke_learning` | take back a learning it recorded |
| `harbor_save_how_to` | save the numbered steps of a job it will do again; versions are kept |
| `harbor_handoff` | leave a note for the next session, or pick one up |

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

## Configuration

Harbor keeps its settings in `~/.harbor/local/harbor.env` (with `--docker`,
`~/.harbor-local/harbor.env`). The app reads it when it starts, so after an edit run
`harbor local stop`, then `harbor local`.

| Setting | What it does |
|---|---|
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | optional. Turn on drafts from uploaded documents and rules read from your corrections. Set them with `harbor local keys` |
| `HARBOR_BACKGROUND_JOBS=off` | stop the background jobs and keep the app running |
| `HARBOR_LOCAL_PORT` | run a second install on another port (1024 to 65535; not with `--docker`) |
| `KG_COSINE_FLOOR` | how close a rule must be to the prompt to be sent (0.32 by default) |

Two go in your shell profile instead, because the daily job runs from your agent's environment:
`HARBOR_UPDATE_CHECK=off` stops the daily update check, `HARBOR_TELEMETRY=0` keeps the usage count
off whatever you answered, and `DO_NOT_TRACK=1` does both.

These are the settings Harbor supports. The server reads other variables too (most start with
`KG_`); they tune recall internally and can change or go away in any release.

`harbor settings` changes how Harbor learns: whether captures wait for review or go live, whether it
learns from your corrections, how many characters a lookup may send, and whether unused rules
retire.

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

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), and
[SECURITY.md](SECURITY.md) to report a vulnerability privately.

## License

[MIT](LICENSE)
