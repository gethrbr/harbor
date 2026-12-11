# Governance

This file says who runs Harbor, how decisions are made, and who does what.

## How decisions are made

Harbor has one maintainer today: GitHub user [`shoustak`](https://github.com/shoustak).
The maintainer makes the final call on what goes into the project.

Decisions are made in the open, on GitHub:

- **Bugs and feature requests** go in [issues](https://github.com/gethrbr/harbor/issues).
  The maintainer says there whether a change is wanted before anyone spends time on it.
- **Code and docs changes** are decided in [pull requests](https://github.com/gethrbr/harbor/pulls).
  A pull request is merged when the maintainer accepts it and CI passes.
- **Questions and larger ideas** go in [Discussions](https://github.com/gethrbr/harbor/discussions).
- **Security problems** are handled in private, as [SECURITY.md](SECURITY.md) says, and
  made public once a fix ships.

When a decision changes how Harbor behaves for users, the reason is written in the pull
request, so anyone can read later why it was made. The rules every change follows are in
[CLAUDE.md](CLAUDE.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Roles

| Role | Who | Duties |
|---|---|---|
| Maintainer | `shoustak` | Reviews and merges pull requests. Keeps CI green. Cuts releases. Triages issues. Answers security reports. Holds admin access to the GitHub org and the npm packages. |
| Security contact | `shoustak` | Reads private reports sent through the [advisory form](https://github.com/gethrbr/harbor/security/advisories/new), replies, fixes the problem and publishes the advisory with credit, as [SECURITY.md](SECURITY.md) describes. |
| Contributor | anyone who opens an issue, a discussion or a pull request | Follows the [Code of Conduct](CODE_OF_CONDUCT.md) and [CONTRIBUTING.md](CONTRIBUTING.md). Keeps each pull request to one change, with a reason. Reports security problems privately, not in a public issue. |

### Review

Every pull request is reviewed by hand by the maintainer. The `main` branch only takes
changes through a pull request, merged as one squashed commit. Force pushes and deleting
`main` are blocked.

### CI

A pull request cannot merge until the required CI checks pass (the `test` and
`first-run` jobs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml)). The
maintainer keeps them passing on `main` and fixes or reverts a change that breaks them.

### Releases

Only the maintainer releases. A release is a version bump merged through a pull request,
then a GitHub release tagged `v<version>` on that commit. The Release workflow
([`.github/workflows/release.yml`](.github/workflows/release.yml)) builds, tests and
publishes everything; no one publishes from a laptop. Release tags cannot be moved or
deleted. The steps are in [CONTRIBUTING.md](CONTRIBUTING.md#releasing).

### Security response

The maintainer, as security contact, answers private reports, keeps the problem private
until a fix ships, then publishes the advisory with credit to the reporter. See
[SECURITY.md](SECURITY.md).

## Becoming a maintainer

There is no formal process yet. Someone who has sent good changes over time may be asked
to help review. Any change to who holds a role is made by editing this file in a pull
request.

## Changing this file

Changes to this file go through a pull request like any other change.

## Continuity

Today one person holds every key: the GitHub org, the npm packages (`harborloop`, its six
`@gethrbr/harborloop-*` platform packages and `harborloop-server`) and the release
environment. There is no second maintainer yet.

If the maintainer cannot continue, the code stays available: everything is in this repo
under the MIT license, so anyone can fork it, build it with the steps in the README and
publish it under a new name. Issues, pull requests and new releases of `harborloop`
itself would stop until a second maintainer is added. Adding one is the first change
this file will get when someone steps up.
