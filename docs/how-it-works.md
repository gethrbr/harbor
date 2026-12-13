# How Harbor works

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
on its own is the update check to the npm registry ([full list](privacy.md#network-calls)).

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

## Benchmark

<p align="center">
  <img src="images/bench-public-repos.svg" alt="Harbor against mem0, basic-memory, claude-mem and keyword search on 122 merged pull requests from 15 public repos. Harbor finds a needed rule on 48 of 117, mem0 44, basic-memory 43, claude-mem 41, BM25 40." width="860">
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
