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

### Tests come with the change

A pull request that adds a feature adds tests for it, and a bug fix adds a test
that fails without the fix. Put them beside the package's other tests
(`src/__tests__/` in most packages). A pull request that changes behaviour with no
test is sent back unless it says why none can be written.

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
