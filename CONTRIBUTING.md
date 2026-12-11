# Contributing to Harbor

Thanks for helping. Bug reports, fixes and new ideas are all welcome.

## Reporting a bug

Open an issue with what you ran, what you expected and what happened. The output
of `harbor doctor` helps most. It prints no secrets, but read it before you paste
it.

A security problem: please do not open an issue. Report it privately from the
repo's Security tab ("Report a vulnerability").

## Sending a change

1. Fork the repo and make a branch.
2. `npm ci`, then run the tests of the package you changed, for example
   `npm test -w packages/cli`.
   The desktop app in `packages/desktop` is not part of the root install, so `npm ci`
   never downloads Electron. To work on it, install it on its own after the root
   install: `npm ci --prefix packages/desktop` (add `ELECTRON_SKIP_BINARY_DOWNLOAD=1`
   when you only run its tests), then `npm test` in that folder.
   On macOS the install, and `npm start`, rename the development Electron to Harbor
   (`scripts/dev-name.mjs` edits only `node_modules/electron`'s Info.plist), so the
   Dock and Cmd-Tab say Harbor. If the Dock still says Electron, it is showing a
   cached name: run `killall Dock` once.
3. Open a pull request that says what changed and why.

Every pull request is reviewed by hand and needs CI to pass. Small, focused pull
requests land fastest.

## Coding standards

The code is TypeScript, and these style guides are enforced by tools:

- **TypeScript in strict mode.** Every package's `tsconfig.json` sets `"strict": true`.
  `npm run typecheck` runs `tsc` on it.
- **ESLint**, with each package's own config:
  - `packages/backend` ([`eslint.config.js`](packages/backend/eslint.config.js)):
    `@eslint/js` recommended, `typescript-eslint` recommended, `import/order`, and a
    rule that routes model calls through `packages/ai/src/lib/llm.ts`.
  - `packages/frontend` ([`.eslintrc.json`](packages/frontend/.eslintrc.json)): the same
    base, plus the React, React Hooks and `jsx-a11y` (accessibility) recommended rules.
  - `packages/ai` ([`eslint.config.js`](packages/ai/eslint.config.js)) and
    `packages/desktop` ([`eslint.config.js`](packages/desktop/eslint.config.js)):
    `@eslint/js` and `typescript-eslint` recommended. The desktop config also makes
    `any` and unhandled promises errors.
  - `packages/cli` and `packages/mcp-server` have no ESLint config; strict TypeScript is
    their check.
- **Prettier** formats `packages/backend` and `packages/frontend`, each with its own
  `.prettierrc`. It runs inside ESLint (`eslint-plugin-prettier`), so a formatting
  difference is a lint error.

Run `npm run typecheck` and `npm run lint` in each package you touched before you open a
pull request. CI runs the same commands on every pull request
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)): the `test` job type-checks
`ai`, `backend`, `mcp-server`, `cli` and `frontend` and lints `ai`, `backend` and
`frontend`, and a pull request cannot merge until it passes. The desktop jobs do the same
for `packages/desktop`. Lint errors fail CI; warnings do not.

Beyond what the tools check, every change follows the house rules in
[CLAUDE.md](CLAUDE.md): no `any`, explicit return types on exported functions, early
returns, no silent errors, and plain error messages that say what to do next. Reviewers
check these by hand.

## Releasing

Maintainers release from this repo:

1. In a pull request, bump `version` in `packages/cli/package.json` and the
   `packages/cli` entry in `package-lock.json`. Merge it.
2. Publish a GitHub release tagged `v<that version>` on the merge commit.

The Release workflow then publishes `harborloop`, its six platform packages and
`harborloop-server` to npm, and `ghcr.io/gethrbr/harbor-local` to GitHub's
registry. If npm is slow and a publish job times out, rerun the failed job:
packages already on npm are skipped.

## License

By sending a change you agree it is released under the MIT license, as the rest
of the repo is.
