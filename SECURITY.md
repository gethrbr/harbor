# Security

## Reporting a problem

Please do not open a public issue for a security problem. Report it privately
from this repo's Security tab ("Report a vulnerability"), or straight at
<https://github.com/gethrbr/harbor/security/advisories/new>. Say what you found,
how to reproduce it, and which version you ran (`harbor --version`).

You will get a reply within a few days. Disclosure is coordinated: the
vulnerability stays private until a fix ships, then the advisory is published
with credit to you, unless you would rather stay unnamed.

## How we respond

1. **Triage.** The maintainer reads the report, tries to reproduce it, and replies
   within a few days to say whether it is a vulnerability and how serious it is.
2. **Fix.** The maintainer fixes it and ships the fix in a new release of
   `harborloop`. The vulnerability stays private until then.
3. **Advisory.** Once the fix is released, the GitHub security advisory is published
   with the affected and fixed versions.
4. **Credit.** The advisory names you as the reporter, unless you asked to stay
   unnamed.

If a report is not a vulnerability, you get a reply saying why. Who handles reports is
in [GOVERNANCE.md](GOVERNANCE.md).

## Supported versions

Only the latest release of `harborloop` gets security fixes. Run
`npm install -g harborloop@latest` to update.

## What counts

Harbor runs on your machine and listens on `127.0.0.1:4100` only. Worth
reporting:

- another local user or a web page reaching the app or its database
- an MCP key, rule or how-to leaking outside the machine
- a guardrail that a command can slip past
- a hook or MCP tool that runs something you did not ask for

Out of scope: problems that need someone who already controls your user
account, and issues in the coding agents themselves.

What Harbor protects against, and what it does not, is set out in
[docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md).

## Verifying a release

**npm packages.** `harborloop`, its six `@gethrbr/harborloop-<platform>` packages and
`harborloop-server` are published only by the Release workflow
([`.github/workflows/release.yml`](.github/workflows/release.yml)), from a GitHub
release tagged `v<version>`. Publishing uses npm trusted publishing (OIDC): there is no
npm token anywhere, and each package names this repository, that workflow and its
`npm-release` environment as its trusted publisher. Because the repository is public,
npm attaches a signed provenance statement to each version the workflow publishes,
linking it to the commit and the workflow run that built it.

`npm audit signatures` verifies the registry signatures and provenance attestations of
the packages installed in a project. Harbor is usually installed globally, so check it
in an empty folder:

```sh
mkdir harbor-check && cd harbor-check
npm init -y
npm install --ignore-scripts harborloop
npm audit signatures
```

It should report verified registry signatures and verified attestations for
`harborloop` and its platform package. The npm page of each version also shows its
provenance.

**Desktop app.** Each GitHub release carries the desktop zips and a `SHA256SUMS.txt`
file. `harbor app` checks the zip against that file before it unpacks it. To check a
download by hand:

```sh
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

The macOS app is ad-hoc signed and not notarized.

**Docker image.** `ghcr.io/gethrbr/harbor-local` is built and pushed by the same
workflow. It is not signed.
