// `harbor allow-once <code> --because "<why>"`
//
// A way past one refusal without switching the rule off. It lets exactly the
// refused call through once, within ten minutes, and puts the person's reason on
// the rule's record.
//
// Local until the call runs. This writes `~/.harbor/allow-once.json` and nothing
// else. The hook spends the grant on the next matching call, and only then does the
// exception exist: it travels as that call's fire, with the reason, through the drain.
//
// A person's verb. The hook refuses the agent's own call to it (`personOnlyVerb`).
// The reason is required because an exception with no reason cannot be reviewed.

import { allowOnce, type Grant, type Refusal } from '../guardrail-rules.js';
import { printable } from '../printable.js';

export interface AllowOnceOptions {
  readonly code: string;
  readonly because: string;
}

export interface AllowOnceResult {
  readonly refusal: Refusal;
  readonly grant: Grant;
}

export class AllowOnceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AllowOnceError';
  }
}

/** Long enough for a sentence, short enough to stay one line on the rule's row. */
const REASON_MAX = 200;

export function runAllowOnce(opts: AllowOnceOptions): AllowOnceResult {
  const code = allowOnce.normalizeCode(opts.code);
  if (code === '') {
    throw new AllowOnceError('Name the code from the refusal: harbor allow-once <code> --because "why"');
  }
  const because = opts.because.replace(/\s+/g, ' ').trim();
  if (because === '') {
    throw new AllowOnceError(
      `Say why, for the rule's record: harbor allow-once ${code} --because "the release branch takes force-pushes"`
    );
  }
  const refusal = allowOnce.findRefusal(code);
  if (refusal === null) {
    throw new AllowOnceError(
      `No refusal with code ${code} on this machine in the last 24 hours. Codes come from a refusal's last lines, and each names one rule and one call.`
    );
  }
  let grant: Grant;
  try {
    grant = allowOnce.grantAllowOnce(refusal, because.slice(0, REASON_MAX));
  } catch (err) {
    // The store refuses to write while another process holds the list; say it plainly.
    throw new AllowOnceError(err instanceof Error ? err.message : String(err));
  }
  return { refusal, grant };
}

export function renderAllowOnce(result: AllowOnceResult): string {
  const minutes = Math.round(allowOnce.ALLOW_ONCE_TTL_MS / 60_000);
  return [
    `Allowed once, for the next ${minutes} minutes: the ${printable(result.refusal.ruleId)} guardrail lets this through one time.`,
    '',
    `    ${result.refusal.subject}`,
    '',
    `When the agent runs it again, the call runs and the exception goes on the rule's record with your reason: "${result.grant.reason}". A different call is refused as before.`,
  ].join('\n');
}
