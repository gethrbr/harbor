/**
 * What kind of help a rule is, labelled once per atom.
 *
 * Process advice ("verify before done", "find root causes") and style (brand,
 * colour, layout taste) rarely change an agent's work: an agent already does the
 * first, and the second reads as a preference it was going to follow anyway. So
 * those two kinds are kept out of the hook's ranked slots; a person can still
 * pin one as always-on, and the MCP search still finds it.
 *
 * This is its own cheap model call, run by the labelling sweep over atoms that
 * have no label yet, so the backfill is the same code as the steady state.
 * Nothing is refused: the label rides on the atom and only the hook's ranking
 * reads it.
 *
 * Precision on the two hidden kinds is what matters. A mechanism or a decision
 * labelled `process_advice` or `style` silently leaves the hook, so the prompt
 * makes both kinds narrow: anything that names this workspace's own code, product,
 * system, number or decision is not process advice, and a constraint something
 * enforces is not style.
 *
 * Never throws: an atom with no label ranks as it always has.
 */
import {
  generateStructuredObject,
  type MeterContext,
  type PiiPosture,
} from '@harbor/ai';
import { z } from 'zod';

import logger from '@/lib/utils/logger';

export const HELP_KINDS = [
  'process_advice',
  'style',
  'dated_plan',
  'decision',
  'mechanism',
  'number_or_url',
  'gotcha',
  'external_fact',
  // `status` and `generic` take no ranked slot.
  'status',
  'generic',
] as const;
export type HelpKind = (typeof HELP_KINDS)[number];

/**
 * The version of the label set. An atom labelled under an older version is
 * labelled again by the sweep, so a kind added later reaches atoms that already
 * carried one of the old kinds. Bump it when a kind is added or a definition
 * moves rules between kinds.
 */
export const HELP_KIND_LABEL_VERSION = 2;

/**
 * Kinds that never take one of the hook's ranked slots: process advice, style,
 * and the kinds that report a state rather than tell the agent anything to do or
 * use (a status row and a content-free line). The dated-plan kind stays ranked:
 * the labeller tends to read any mechanism that mentions a date as one, and
 * one with a resolvable date already leaves on that date (`expiresAt`). A
 * person can still pin any of these as always-on, and the MCP search still
 * finds them.
 */
export const HOOK_UNRANKED_HELP_KINDS: ReadonlySet<HelpKind> = new Set([
  'process_advice',
  'style',
  'status',
  'generic',
]);

/**
 * What the hook passes as `unrankedHelpKinds`. `KG_HOOK_KIND_FILTER=off` turns
 * the filter off without a deploy: every kind ranks again, labels stay on the
 * atoms.
 */
export function hookUnrankedHelpKinds(): ReadonlySet<HelpKind> | undefined {
  return process.env.KG_HOOK_KIND_FILTER === 'off'
    ? undefined
    : HOOK_UNRANKED_HELP_KINDS;
}

export function isHelpKind(value: unknown): value is HelpKind {
  return (
    typeof value === 'string' &&
    (HELP_KINDS as readonly string[]).includes(value)
  );
}

/** Rules per call. One call labels a batch. */
export const HELP_KIND_BATCH = 20;
const HELP_KIND_TIMEOUT_MS = 30_000;
/** A rule is cut to this before it is sent: the kind shows in the first lines. */
const HELP_KIND_BODY_CHARS = 1200;

const HelpKindSchema = z.object({
  labels: z.array(
    z.object({
      n: z.number().int(),
      kind: z.enum(HELP_KINDS),
    })
  ),
});

const MEMORY_OWNER = "a developer's";
const GROUP_WORD = 'space';
const THIS_OWNER = "this person's";
const RULE_OWNER = 'the person';

const HELP_KIND_SYSTEM_PROMPT = `You label each rule from ${MEMORY_OWNER} shared memory with the ONE kind of help it gives a coding agent. Rules are numbered; answer one label per number.

KINDS:
- process_advice: generic working-method advice that would fit any ${GROUP_WORD}: plan first, verify before calling it done, find root causes, keep changes small, ask before big decisions, re-plan when stuck, write plans in a folder. It names nothing specific to ${THIS_OWNER} product, code, systems, customers or past decisions. If the rule names a specific system, file, command, product surface, value or a decision ${RULE_OWNER} made, it is NOT process_advice.
- style: how something should look or read, as a matter of taste: visual design, brand feel, layout, imagery, copy tone, formatting. A rule that gives exact values to use (hex colours, a palette, sizes, a token or component name) is number_or_url. A rule about which words must or must not appear (how the product is spelled, what a message or demo may say, in what order) is a decision. A constraint a system, a customer or the law enforces is not style.
- dated_plan: a plan, schedule, freeze or deadline tied to a date, which stops being true after it.
- decision: a choice ${RULE_OWNER} made about what to do or not do (product, business, process, priorities, who it is for), usually with its reason, that is not mere taste.
- mechanism: how ${RULE_OWNER}'s own product or code works: what a module does, why a behaviour happens, which component owns what.
- number_or_url: the point is a specific value to reuse: a URL, id, path, port, account, price, constant, version or exact command.
- gotcha: a trap that cost time: something that looks like it works but fails, and why.
- external_fact: a fact about the outside world: a vendor, a competitor, a tool's behaviour, a platform's limits, a person or company outside the ${GROUP_WORD}.
- status: a progress report with nothing for an agent to do, use or understand: a count or score from one run ("12 of 16 were right", "0 log lines in 14 days", "3 of 3 posts went out"), that something was deployed, merged, released, published, scheduled or attempted on a date, which step a piece of work had reached, a probe or test row written to check a pipeline. It is status ONLY when the line stops there. If the line also says how a system behaves, what a component does or refuses, what a setting changes, or which path something takes, it is mechanism, even when it is phrased as a change ("now does", "has been", "since <date>"). A measured value the agent must reuse is number_or_url; a trap is gotcha; a choice with a reason is decision.
- generic: a line an agent cannot act on at all: a restatement of what the product or ${GROUP_WORD} is, a mention that something exists with no name, value, location or instruction ("the ${GROUP_WORD} has a demo video", "the ${GROUP_WORD} uses a cloud provider"), a placeholder, a greeting, a test row. A line that names a specific behaviour, cause, file, tool or value is never generic.

When two kinds fit, pick the one an agent most needs from it: a value it cannot guess (number_or_url), a trap (gotcha), how the system works (mechanism), a choice it would not otherwise know (decision). Use process_advice, style, status and generic only when you are sure nothing more specific fits: when in doubt, choose the other kind.`;

export interface HelpKindItem {
  readonly id: string;
  readonly body: string;
}

interface LabelHelpKindsOptions {
  readonly items: readonly HelpKindItem[];
  /** WHO may be named in the text sent. Build it with `workspacePii`. */
  readonly pii: PiiPosture;
  readonly meter?: MeterContext;
  readonly signal?: AbortSignal;
}

/**
 * The kind of each item, by id, for up to {@link HELP_KIND_BATCH} items per
 * call. An item the model skipped or a failed call is simply absent.
 */
export async function labelHelpKinds(
  opts: LabelHelpKindsOptions
): Promise<Map<string, HelpKind>> {
  const labelled = new Map<string, HelpKind>();
  if (opts.items.length === 0) return labelled;
  // Resolved lazily, as `rerank.ts` does and for its reason: `kg-models.ts`
  // throws at import when a test's own `ai` mock lacks a model constant, and the
  // service imports this module, so a module-scope import here would fail every
  // suite that imports the service with an inline `ai` mock.
  const { KG_HELP_KIND_MODEL } = await import('@/lib/constants/kg-models');
  for (let start = 0; start < opts.items.length; start += HELP_KIND_BATCH) {
    const batch = opts.items.slice(start, start + HELP_KIND_BATCH);
    // Numbers, not atom ids: shorter, and nothing to echo back wrong.
    const prompt = batch
      .map(
        (item, i) =>
          `${i + 1}. ${item.body.replace(/\s+/g, ' ').trim().slice(0, HELP_KIND_BODY_CHARS)}`
      )
      .join('\n');
    try {
      const { data } = await generateStructuredObject({
        provider: KG_HELP_KIND_MODEL.provider,
        model: KG_HELP_KIND_MODEL.model,
        schema: HelpKindSchema,
        schemaName: 'HelpKinds',
        systemPrompt: HELP_KIND_SYSTEM_PROMPT,
        prompt,
        temperature: 0,
        maxTokens: 40 * batch.length + 100,
        signal: opts.signal ?? AbortSignal.timeout(HELP_KIND_TIMEOUT_MS),
        meter: opts.meter,
        pii: opts.pii,
      });
      for (const { n, kind } of data.labels) {
        const item = batch[n - 1];
        if (item && !labelled.has(item.id)) labelled.set(item.id, kind);
      }
    } catch (error) {
      logger.warn(
        '[help-kind] a batch went unlabelled; the next sweep retries it',
        {
          items: batch.length,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }
  return labelled;
}
