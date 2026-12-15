// The install count: one anonymous event the first time Harbor runs on a machine.
//
// Downloads cannot say how many people installed Harbor: every platform package is fetched
// thousands of times by mirrors and scanners. This event is sent once per machine and carries
// no id, so it counts installs and nothing else. It is on by default, `harbor init` says so
// when it sends, and `HARBOR_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off. The README's
// "What Harbor sends" lists the same fields.
//
// Sent from the end of `harbor init` (which `harbor local` and the app's setup run) and from
// `harbor daily`, which counts machines that installed before this version. The stamp lives in
// its own file, `~/.harbor/install-count.json`, apart from the weekly count's setting. It is
// written only after PostHog accepted the event, so a failed send is tried again next time.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureConfigDir, writeFileAtomic } from './lock.js';
import { harborDir } from './paths.js';
import type { AgentId } from './providers/detect.js';
import { envOptOut, usageTarget } from './telemetry.js';

/** The PostHog event name. */
export const INSTALL_EVENT = 'harbor_install';

/** A send waits this long, then is dropped and tried again on the next run. */
export const INSTALL_TIMEOUT_MS = 3000;

/** Where the install was first seen: a setup, or a daily run on a machine set up before. */
export type InstallVia = 'init' | 'daily';

/** Exactly what the one send carries. Adding a field here is a change to the README too. */
export interface InstallPayload {
  readonly version: string;
  readonly os: string;
  readonly arch: string;
  readonly via: InstallVia;
  readonly agents: readonly AgentId[];
}

/** What the payload is built from: injected so tests never read this Mac's agents. */
export interface InstallFacts {
  readonly version: () => Promise<string>;
  readonly agents: () => Promise<readonly AgentId[]>;
  readonly platform: string;
  readonly arch: string;
}

/** How one try ended. */
export type InstallSendResult =
  | { readonly kind: 'sent' }
  | { readonly kind: 'skipped'; readonly why: 'env' | 'ci' | 'no-key' | 'already-sent' }
  | { readonly kind: 'failed'; readonly message: string };

export function installCountFile(): string {
  return join(harborDir(), 'install-count.json');
}

/** A truthy-looking env value: anything but empty, `0`, `false`, `off`, `no`. */
function envSaysYes(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && !['0', 'false', 'off', 'no'].includes(value);
}

/** CI and test runs are not installs: counting them would count our own pipelines. */
export function isAutomatedRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return envSaysYes(env['CI']) || env['VITEST'] !== undefined || env['NODE_ENV'] === 'test';
}

/** When this machine's install was counted, or null when it never was. */
export async function installCountedAt(path: string = installCountFile()): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const sentAt = (parsed as Record<string, unknown>)['sentAt'];
    return typeof sentAt === 'string' && sentAt !== '' ? sentAt : null;
  } catch {
    return null;
  }
}

/** The payload, built from exactly its five fields. */
export function buildInstallPayload(input: {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly via: InstallVia;
  readonly agents: readonly AgentId[];
}): InstallPayload {
  return {
    version: input.version,
    os: input.platform,
    arch: input.arch,
    via: input.via,
    agents: [...new Set(input.agents)].sort(),
  };
}

/**
 * The body PostHog's capture endpoint takes. `distinct_id` is new on every call and stored
 * nowhere, so two events can never be tied to each other or to a person.
 */
export function installCaptureBody(payload: InstallPayload, key: string, distinctId: string = randomUUID()): Record<string, unknown> {
  return {
    api_key: key,
    event: INSTALL_EVENT,
    distinct_id: distinctId,
    properties: {
      version: payload.version,
      os: payload.os,
      arch: payload.arch,
      via: payload.via,
      agents: payload.agents,
      $process_person_profile: false,
      $geoip_disable: true,
    },
  };
}

/** The real facts: this CLI's version and the agents carrying Harbor's hooks. */
export async function systemInstallFacts(): Promise<InstallFacts> {
  const { readCliVersion } = await import('./machine.js');
  const { hookedAgents } = await import('./providers/registration.js');
  return {
    version: readCliVersion,
    agents: () => hookedAgents(),
    platform: process.platform,
    arch: process.arch,
  };
}

/**
 * Send the install event once per machine. Never throws, gives up after
 * `INSTALL_TIMEOUT_MS`, and stamps the machine only once PostHog accepted it.
 */
export async function sendInstallOnce(input: {
  readonly via: InstallVia;
  readonly facts: InstallFacts;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly path?: string;
  readonly target?: { readonly url: string; readonly key: string } | null;
  readonly fetchImpl?: typeof fetch;
}): Promise<InstallSendResult> {
  try {
    const env = input.env ?? process.env;
    const path = input.path ?? installCountFile();
    if (envOptOut(env) !== null) return { kind: 'skipped', why: 'env' };
    if (isAutomatedRun(env)) return { kind: 'skipped', why: 'ci' };
    if ((await installCountedAt(path)) !== null) return { kind: 'skipped', why: 'already-sent' };
    const target = input.target === undefined ? usageTarget() : input.target;
    if (target === null) return { kind: 'skipped', why: 'no-key' };

    const payload = buildInstallPayload({
      version: await input.facts.version(),
      platform: input.facts.platform,
      arch: input.facts.arch,
      via: input.via,
      agents: await input.facts.agents(),
    });
    const response = await (input.fetchImpl ?? fetch)(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(installCaptureBody(payload, target.key)),
      signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
    });
    if (!response.ok) return { kind: 'failed', message: `The install count was refused (${response.status}).` };
    await ensureConfigDir(harborDir());
    const sentAt = (input.now ?? new Date()).toISOString();
    await writeFileAtomic(path, `${JSON.stringify({ sentAt, via: input.via }, null, 2)}\n`);
    return { kind: 'sent' };
  } catch (err) {
    return { kind: 'failed', message: err instanceof Error ? err.message : String(err) };
  }
}

/** The one line `harbor init` prints when it sent the count. */
export const INSTALL_SENT_LINE =
  'Sent one anonymous install count (version, OS, connected agents). To turn it off: HARBOR_TELEMETRY=0. https://github.com/gethrbr/harbor#what-harbor-sends';

/** What `harbor daily` prints on its install line. */
export function describeInstallSend(result: InstallSendResult): string {
  switch (result.kind) {
    case 'sent':
      return 'Sent the one-time anonymous install count.';
    case 'failed':
      return `Could not send the install count: ${result.message} It tries again on the next run.`;
    default:
      return {
        env: 'Off on this run (an env variable says so).',
        ci: 'Not counted: this is a CI or test run.',
        'no-key': 'This build has no address to send to.',
        'already-sent': 'Already counted.',
      }[result.why];
  }
}
