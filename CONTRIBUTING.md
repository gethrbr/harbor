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
3. Open a pull request that says what changed and why.

Every pull request is reviewed by hand, and the same code also ships in Harbor's
hosted version, so a change can take a few days to land. Small, focused pull
requests land fastest.

## License

By sending a change you agree it is released under the MIT license, as the rest
of the repo is.
