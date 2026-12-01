// app.ts imports this module first, so `.env` is loaded and checked before any
// module that reads `process.env` at import time. It is a module, not two calls
// between app.ts's imports, because `npm run dev` runs app.ts through ts-node's
// swc mode, which moves every import above the statements around it: a
// `dotenv.config()` there ran after all of them, and the GitHub App config read
// an empty environment. The tsc build keeps statement order, so prod never saw it.
import dotenv from 'dotenv';

import { validateEnv } from './env';

dotenv.config();
validateEnv();
