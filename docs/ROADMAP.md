<!--
DRAFT for the maintainer to confirm. Every item below comes from a decision already made
or from work the repo shows in progress. Confirm, edit or remove each one before this is
treated as the project's roadmap.
-->

# Roadmap

What Harbor plans to do over the next year, and what it does not plan to do. Plans
change; this file is updated in a pull request when they do. To suggest something, open
a [Discussion](https://github.com/gethrbr/harbor/discussions) or an
[issue](https://github.com/gethrbr/harbor/issues).

## Planned

- **The desktop app on Windows and Linux.** The desktop app ships for macOS today. The
  Windows and Linux builds are planned for an upcoming release. The release workflow
  already builds them behind one switch (`DESKTOP_PLATFORMS` in
  [`.github/workflows/release.yml`](../.github/workflows/release.yml)), and CI runs the
  Windows jobs as "reported, not required" until they pass.
- **`harbor local` on Windows.** It first ran on Windows in December 2026 and is not
  proven there yet ([README](../README.md#platforms-and-requirements)). The Windows CLI
  tests run in CI, reported but not required, with the files still failing listed in
  `packages/cli/windows-known-failures.json`.

## In progress

- **Harbor Code.** A Threads page that shows every agent chat, with Harbor's memory in
  it.

## What Harbor will keep doing

- **Local first.** Harbor runs on the user's computer. Prompts, rules, code and the
  database stay there.
- **Open source.** The whole product is in this repo, under the MIT license.

## Not planned

- **A hosted cloud service.** There is no Harbor cloud, and none is planned.
- **Sending user data to a server the user did not set up.** Any new network call needs
  a reason in its pull request ([CLAUDE.md](../CLAUDE.md)).
