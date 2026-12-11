# Security

## Reporting a problem

Please do not open a public issue for a security problem. Report it privately
from this repo's Security tab ("Report a vulnerability"), or straight at
<https://github.com/gethrbr/harbor/security/advisories/new>. Say what you found,
how to reproduce it, and which version you ran (`harbor --version`).

You will get a reply within a few days. Disclosure is coordinated: the
vulnerability stays private until a fix ships, then the advisory is published
with credit to you, unless you would rather stay unnamed.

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
