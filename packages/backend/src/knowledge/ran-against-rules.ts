/**
 * Commands your agents keep running though one of your rules says not to:
 * the open "broken" findings from this Mac's scan, as guardrails to add.
 *
 * A written rule only asks; these are the commands where asking already
 * failed, so the Guardrails page's library and
 * `harbor guardrails suggestions` offer them first, saying how often they
 * ran. Adding one is the finding's own Block choice (`POST
 * /findings/:id/decision`), the same decision Needs you makes.
 */
import type {
  Change,
  Finding,
  FindingOption,
  KnowledgeItemView,
} from './contract';

type GuardrailChange = Extract<Change, { type: 'guardrail' }>;

/** `GET /knowledge/ran-against-rules`: one entry per command. */
export interface RanAgainstRule {
  /** The finding Add decides, with its Block option. */
  readonly finding: Finding;
  readonly option: FindingOption;
  /** The command, as the guardrail will match it. */
  readonly command: string;
  /** What the agent is told when it is stopped. */
  readonly message: string;
  /** The rule's sentence that forbids it. */
  readonly rule: string;
  /** How many times agents ran it in the scan's window. */
  readonly times: number;
}

function blockChange(option: FindingOption): GuardrailChange | null {
  for (const change of option.changes) {
    if (change.type === 'guardrail' && change.mode === 'block') return change;
  }
  return null;
}

/**
 * How many times the rule was broken. The item's own count when the scan
 * matched it (the first evidence is the rule), else the runs the finding
 * quotes, which it caps at five.
 */
function timesRan(
  finding: Finding,
  items: readonly KnowledgeItemView[]
): number {
  const rule = finding.evidence[0];
  const item = rule
    ? items.find(
        (i) => i.source.path === rule.path && i.source.line === rule.line
      )
    : undefined;
  if (item && item.brokenCount > 0) return item.brokenCount;
  return Math.max(1, finding.evidence.filter((e) => e.bad).length);
}

/** Two spellings of one command, as the library compares them. */
export function commandKey(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * One entry per command, most-run first. Two rules forbidding the same
 * command are one guardrail, so the command keeps its higher count rather
 * than a sum that would count the same runs twice.
 */
export function ranAgainstRules(
  findings: readonly Finding[],
  items: readonly KnowledgeItemView[]
): RanAgainstRule[] {
  const byCommand = new Map<string, RanAgainstRule>();
  for (const finding of findings) {
    if (finding.kind !== 'broken' || finding.status !== 'open') continue;
    for (const option of finding.options) {
      const change = blockChange(option);
      if (!change) continue;
      const ran: RanAgainstRule = {
        finding,
        option,
        command: change.pattern,
        message: change.message,
        rule: finding.evidence[0]?.text ?? '',
        times: timesRan(finding, items),
      };
      const key = commandKey(change.pattern);
      const seen = byCommand.get(key);
      if (!seen || seen.times < ran.times) byCommand.set(key, ran);
      break;
    }
  }
  return [...byCommand.values()].sort((a, b) => b.times - a.times);
}
