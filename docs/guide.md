# Using Harbor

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

<table>
  <tr>
    <td width="50%"><img src="images/code-agents.png" alt="A new chat: the agent tabs for Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode, and Claude Code's models, with the folder, effort and Look only beside the message." width="100%"></td>
    <td width="50%"><img src="images/code-changes.png" alt="The Changes tab beside the chat: src/routes/checkout.ts, +9 -1, the rate limit added in the diff, and a Commit 1 file button." width="100%"></td>
  </tr>
  <tr>
    <td align="center">Pick the agent and the model for each chat.</td>
    <td align="center">Read the diff and commit, without leaving the chat.</td>
  </tr>
</table>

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

**To fix.** How many of your rules each agent reads, then the worst gaps first: a rules file an
agent never reads, rules that reach only some agents, the same rule written twice. Each has one
named fix and a Skip. **Who gets what** shows every rules file against every agent.

<p align="center">
  <img src="images/app-to-fix.png" alt="To fix: 5 things to fix. A row of the six agents with how many of the 12 rules each reads, from Claude Code 7 of 12 to Gemini CLI 2 of 12. Then: Claude Code never reads the 1 rule in shop-api's AGENTS.md, with Make Claude read AGENTS.md; 9 shop-api rules don't reach every agent, with Send to 6 agents; the same rule is written twice in style.mdc and CLAUDE.md, with Keep the copy in CLAUDE.md." width="900">
</p>

**Every rule, and who gets it.** All your rules in one list, grouped by project, with each agent's
logo lit when it reads the rule. Edit a rule written in two files and both change. Give it to the
agents that miss it with one click.

**Learnings.** What your agents learned while they worked, kept in Harbor and given to every agent.
A learning that repeats a line in a rules file is marked Written twice.

**Manage skills.** Every skill your agents can load, where it comes from, which agents see it, and
how often it was used in the last 30 days. Turn off what you never use, one at a time or all at once.

**Every change has an Undo.** Harbor shows each change before it writes, keeps the whole previous
file, and lists every write on the Changes page with Undo and Restore.

**Blocked commands.** Turn on the guardrails you want from a ready-made list, or write your own. "Would this be stopped?" tests a command without running it.

<p align="center">
  <img src="images/app-blocked.png" alt="Blocked commands: 6 on. git branch -D and npm publish are Holding, so the agent asks first; terraform apply, prisma migrate reset, git reset --hard and git push --force are Blocking. Each row says why it is stopped." width="900">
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
