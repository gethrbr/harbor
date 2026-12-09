/**
 * Commands your agents keep running though one of your rules says not to:
 * the open "broken" findings from this Mac's scan, as guardrails to add.
 *
 * A written rule only asks; these are the commands where asking already
 * failed, so the library offers them first, saying how often they ran.
 * The server picks them (`GET /knowledge/ran-against-rules`,
 * `backend/src/knowledge/ran-against-rules.ts`), so the page and
 * `harbor guardrails suggestions` offer the same list.
 */
import { type UseQueryResult, useQuery } from "@tanstack/react-query";

import { kmKeys } from "@/components/km/api";
import api from "@/lib/api/axios";
import type { Finding, FindingOption } from "@/lib/api/knowledge-contract";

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

/**
 * Most-run first, one per command. Under the findings key, so deciding a
 * finding (which refreshes the findings) refreshes this list too.
 */
export function useRanAgainstRules(): UseQueryResult<RanAgainstRule[]> {
  return useQuery({
    queryKey: [...kmKeys.findings(), "ran-against-rules"],
    queryFn: async () => {
      const { data } = await api.get<RanAgainstRule[]>(
        "/knowledge/ran-against-rules",
      );
      return data;
    },
  });
}

/** Two spellings of one command, as the library compares them. */
export function commandKey(command: string): string {
  return command.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The Where column's words for a command your agents ran. */
export function ranLabel(times: number): string {
  return times === 1
    ? "Your agents ran this once"
    : `Your agents ran this ${times.toLocaleString("en-US")} times`;
}
