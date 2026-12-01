# Rules for this repo

These are the rules every change to Harbor follows, for people and for coding agents.
Pull requests are reviewed against them.

## The shape of the repo

- `packages/cli` is the `harborloop` command. `packages/backend` is the local app's API,
  `packages/frontend` its web app, `packages/mcp-server` the MCP tools agents call,
  `packages/ai` the model calls they share.
- Harbor runs on the user's own computer. Nothing in this repo may send a user's rules,
  prompts, code or files to a server the user did not set up. A new network call needs a
  reason in the pull request.

## Code

- TypeScript with no `any`. Use `unknown` and narrow it, a generic, or a real type.
- Explicit return types on exported functions.
- Early returns over nesting. `const` over `let`, never `var`.
- No `@ts-ignore` or `eslint-disable` without a comment saying why.
- Handle every promise rejection. Never swallow an error silently.

## Errors a user sees

- Say what went wrong, why, and what to do next, in plain words. Never print a raw stack
  or a bare error code to the user.

## The CLI and the user's machine

- The CLI decides it is talking to the local app from `edition: 'local'` in
  `~/.harbor/auth.json`, never from a `localhost` URL.
- Tests must never read or write the real home folder, `~/.harbor`, `~/.claude`,
  `~/.codex` or the user's launchd or systemd jobs. Give every test its own scratch
  `HOME` and `HARBOR_HOME`, and read them at call time, not at import.
- Hooks run on every agent prompt. Keep them fast, and never let a hook failure break
  the agent's session.

## The database

- A change to `packages/backend/prisma/schema.prisma` ships with a new migration folder
  in `packages/backend/prisma-local/migrations/`. Never edit a migration that has
  already shipped.
- Never run `prisma migrate reset` or `prisma db push`: they wipe or skip migrations on
  a user's data.

## Secrets

- No keys, tokens or credentials in the code, tests or fixtures. Configuration comes
  from environment variables.
- Test data and screenshots use made-up names, repos and rules, never data from a real
  machine.

## Before a pull request

- `npm run typecheck`, `npm run lint` and `npm test` pass in every package you touched.
- One logical change per pull request, with a Conventional Commits title
  (`feat:`, `fix:`, `chore:`, `docs:`).
- A change a user can see updates `README.md` in the same pull request.
