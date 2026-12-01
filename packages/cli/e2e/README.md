# CLI end-to-end tests

Build the CLI, then run the offline suites. They use temporary home directories and stub servers to check hook installation, recall, capture and uninstall.

```sh
npm run build -w packages/cli
npm run e2e:offline -w packages/cli
```
