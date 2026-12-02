// What the compiled binary runs for `--harbor-daily`: the daily job, silently, exit 0.
//
// 🔑 Started detached by the prompt hook (`hooks/_daily.mjs`) with its output ignored, so
// there is nobody to print to and nothing to fail. `harbor daily` is the same work with a
// person watching. 📎 `binary-entry.mjs`.

import { readAuth } from './auth/store.js';
import { runDaily } from './daily.js';
import { resolveEndpointsWithSaved } from './endpoints.js';

readAuth()
  .then((saved) => runDaily({ endpoints: resolveEndpointsWithSaved(saved) }))
  .then(
    () => process.exit(0),
    () => process.exit(0)
  );
