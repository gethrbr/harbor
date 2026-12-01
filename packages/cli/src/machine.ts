// This machine's id, the thing a delivery receipt is attributed to, so a Space
// can say which of its people's machines has the file.
//
// Minted once at random, never derived: a hostname is edited, a MAC belongs to
// whichever interface answered first, and a derived id would give one machine a
// second card that nothing could merge back.
//
// It is not a credential. The bearer says who is asking; this says which of
// their machines. `McpConnection` is not this: it keys on (userId, workspaceId,
// provider), so two of one person's laptops share a row.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hostname, platform, release } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bakedVersion } from './build-info.js';
import { ensureConfigDir, updateFileLocked } from './lock.js';
import { machineFile } from './paths.js';

/** What `machine.json` holds. Two fields, and it never grows a third lightly. */
export interface MachineIdentity {
  /** A v4 UUID, minted on first use and never rewritten. */
  readonly id: string;
  /** When this machine first introduced itself. ISO-8601. */
  readonly createdAt: string;
}

/**
 * What the report says about the machine it came from.
 *
 * Everything but `id` is re-read on every report rather than stored, because
 * every one of them changes without asking: an OS updates, the CLI updates, a
 * laptop is renamed. Storing them would freeze the answer at `init` and the map
 * would show a machine as it was the day somebody signed in.
 */
export interface MachineFacts extends MachineIdentity {
  readonly hostname: string;
  /** `darwin` · `linux` · `win32` - `process.platform`'s vocabulary. */
  readonly os: string;
  /** Kernel version. Support reads this; nothing branches on it. */
  readonly osVersion: string;
  /** The version of `harborloop` that produced the report. */
  readonly cliVersion: string;
}

const isIdentity = (raw: unknown): raw is MachineIdentity => {
  if (raw === null || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return typeof obj['id'] === 'string' && obj['id'].length > 0;
};

/**
 * Read this machine's id, minting it on first call.
 *
 * The read is inside the cross-process lock, or two processes on a fresh
 * machine would each mint an id. A malformed file is replaced, not repaired: its
 * only field is an opaque id, and a new id beats a program that cannot start.
 */
export async function readMachineIdentity(): Promise<MachineIdentity> {
  let identity!: MachineIdentity;
  await ensureConfigDir(dirname(machineFile()));
  await updateFileLocked(machineFile(), (existing) => {
    if (existing.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(existing);
        if (isIdentity(parsed)) {
          identity = parsed;
          // `updateFileLocked` skips the write outright when the transform
          // returns what it was given, so the common path touches no bytes.
          return existing;
        }
      } catch {
        // Falls through to the mint below.
      }
    }
    identity = { id: randomUUID(), createdAt: new Date().toISOString() };
    return `${JSON.stringify(identity, null, 2)}\n`;
  });
  return identity;
}

/**
 * The CLI's own version, read from `package.json` at runtime.
 *
 * Read rather than inlined, for the reason `harbor --version` gives: a
 * version baked into the bundle and a version in `package.json` are two facts
 * that can disagree. Failure is `'unknown'` - a report that arrives without a
 * version is worth more than one that never arrives.
 */
export async function readCliVersion(): Promise<string> {
  const baked = bakedVersion();
  if (baked !== undefined) return baked;
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Identity plus the facts that change on their own. */
export async function readMachineFacts(): Promise<MachineFacts> {
  const identity = await readMachineIdentity();
  return {
    ...identity,
    hostname: hostname(),
    os: platform(),
    osVersion: release(),
    cliVersion: await readCliVersion(),
  };
}
