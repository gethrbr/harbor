// `harbor telemetry on|off|status`: the opt-in usage count (`src/telemetry.ts`).
//
// The app's Settings switch runs this same command with `--json`, so the CLI and the
// app change one file the same way.

import {
  setUsage,
  usageStatus,
  type UsageFacts,
  type UsageStatus,
} from '../telemetry.js';

export const TELEMETRY_ACTIONS = ['status', 'on', 'off'] as const;
export type TelemetryAction = (typeof TELEMETRY_ACTIONS)[number];

export const TELEMETRY_USAGE =
  'Usage: harbor telemetry [status|on|off] [--json]\n' +
  '  status  what the weekly anonymous count would send next, and when\n' +
  '  on      send it, once a week\n' +
  '  off     send nothing, and forget the random id';

export async function runTelemetry(input: {
  readonly action: TelemetryAction;
  readonly facts: UsageFacts;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<UsageStatus> {
  const now = input.now ?? new Date();
  if (input.action !== 'status') await setUsage(input.action === 'on', now);
  return usageStatus({
    facts: input.facts,
    now,
    ...(input.env ? { env: input.env } : {}),
  });
}
