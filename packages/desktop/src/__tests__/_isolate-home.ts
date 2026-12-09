import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every test file starts in its own scratch HOME, with no HARBOR_HOME of the
// person's leaking in. The code reads both at call time, so this is enough.
const home = mkdtempSync(join(tmpdir(), 'harbor-desktop-home-'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
delete process.env['HARBOR_HOME'];
