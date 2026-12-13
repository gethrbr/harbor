import { kgRecallInvitation } from '@/services/knowledge-graph.service';
import { PREFERENCES_PREAMBLE } from '@/services/personal-preferences.service';

/** The same standing as `PREFERENCES_PREAMBLE`, said without an order. */
const PLAIN_RULES_OWNER = "the repo's";
const PLAIN_RULE_ABOVE = 'a rule';
const PLAIN_PREFERENCES_PREAMBLE =
  'Preferences of the person you are working with, saved by an agent from what it took to be their words. They are theirs, not ' +
  PLAIN_RULES_OWNER +
  ' rules: ' +
  PLAIN_RULE_ABOVE +
  ' above, or the person dropping one by name, comes first.';

/**
 * A finished recall block as a plain client (`isPlainClient`) reads it. These
 * two lines tell the model what to do, so they are removed from the reply.
 *
 * One pass over the whole string, because the recall offer reaches a block by two
 * roads, the scoped pass and the wider one, and both sit in budget maths every
 * other client shares. The trust lead and the note on outside sources stay:
 * they stop the rules below them being read as orders.
 */
export function plainReply(block: string): string {
  return block
    .replaceAll(`${kgRecallInvitation()}\n`, '')
    .replace(PREFERENCES_PREAMBLE, PLAIN_PREFERENCES_PREAMBLE);
}
