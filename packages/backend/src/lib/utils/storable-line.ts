import { scrubEmails } from '@/lib/utils/scrub-emails';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';

/**
 * Text a session typed, as it may be stored and shown in the workspace: one line,
 * no credentials, no email addresses, cut to `maxChars` with an ellipsis.
 * Empty when nothing is left.
 *
 * One pipeline for every door a session's words come through (an agent's
 * `wrong:` line, a revoke's `reason`), so a redaction fix lands on all of them
 * rather than on the copy someone remembered.
 */
export function storableLine(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  const clean = scrubEmails(redactSecretsInString(oneLine).text);
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}
