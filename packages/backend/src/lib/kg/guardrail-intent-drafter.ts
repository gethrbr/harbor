/**
 * Guard rules from a sentence: "agents must never change AWS IAM" becomes the
 * guardrails that catch it, for a curator to tick and save.
 *
 * See `guardrail-drafter.ts`, which does the same for one saved rule and
 * one command.
 *
 * Same contract as "Enforce this": this module never decides anything.
 * Nothing it returns refuses a call until a curator saves a rule (which creates
 * it observing) and later arms it on the row. One model call per click.
 *
 * A pattern list cannot cover a sentence, and the draft says so. No matcher
 * catches a Python script that calls IAM through boto3. Those calls are left to
 * the sentence itself, saved as a rule, which agents read before they act
 * and the action check judges per call (a pause, not a stop). `leftToTheRule`
 * is where the draft names what it cannot catch.
 *
 * It never drafts a remedy, for the reason `guardrail-drafter.ts` gives:
 * a model-written "run instead" is a model choosing what runs on a person's
 * machine.
 *
 * It never rejects. A model error, a timeout, or a draft with no usable
 * matcher returns `{ outcome: 'failed' }` or drops the unusable rule, so the
 * box on the page says what happened instead of erroring.
 *
 * The examples are written by the model, not read from anyone's work.
 * The server never sees a command's arguments (`GuardrailFire` keeps the
 * program only), so a preview of real calls is `harbor guardrail test` on the
 * person's machine, which the page points to.
 *
 * DB-free and pure, like `guardrail-drafter.ts`, so it is testable on text alone.
 */
import {
  generateStructuredObject,
  isProviderAvailable,
  type MeterContext,
  type PiiPosture,
  type Provider,
} from '@harbor/ai';
import { z } from 'zod';

import { GUARDRAIL_DRAFT_MODEL } from '@/lib/constants/kg-models';
import {
  COMMAND_MATCHER_LANGUAGE,
  MAX_GUARDRAIL_TITLE,
} from '@/lib/kg/guardrail-drafter';
import logger from '@/lib/utils/logger';
import {
  draftedCommandMatcherSchema,
  draftedFileMatcherSchema,
  draftedMcpMatcherSchema,
  type DraftedCommandMatcher,
  type DraftedFileMatcher,
  type DraftedMcpMatcher,
} from '@/lib/validations/guardrail.validation';

/** One call behind one click; a sentence can need several rules, so a bit more than one. */
const DRAFT_TIMEOUT_MS = 45_000;

/** Up to twelve rules with examples. Generous, so the JSON never truncates. */
const DRAFT_MAX_TOKENS = 4_000;

/**
 * Enough for a family of subcommands (IAM has more mutating verbs than this),
 * few enough to read before ticking.
 */
export const MAX_INTENT_RULES = 12;

/** Examples per rule, and calls that pass. Enough to see the shape, few enough to read. */
const MAX_EXAMPLES = 3;
const MAX_PASSES = 4;
const MAX_QUESTIONS = 2;

/** A line the page shows. Anything longer is the model writing an essay. */
const MAX_LINE = 240;

/**
 * `.nullable()`, never `.optional()`: OpenAI's strict `response_format` 400s
 * a schema whose `required` does not list every key. `GuardrailDraftSchema`.
 */
const DraftedRuleSchema = z.object({
  kind: z.enum(['command', 'file', 'mcp']),
  // command
  program: z.string().nullable(),
  argv: z.array(z.string()).nullable(),
  flags: z.array(z.string()).nullable(),
  anyFlags: z.array(z.string()).nullable(),
  notFlags: z.array(z.string()).nullable(),
  afterToken: z.string().nullable(),
  minPositional: z.number().int().nullable(),
  // file
  fileTool: z.enum(['Write', 'Edit', 'Read']).nullable(),
  pathGlob: z.array(z.string()).nullable(),
  notPathGlob: z.array(z.string()).nullable(),
  // mcp
  mcpTool: z.string().nullable(),
  mcpServer: z.string().nullable(),
  /** The sentence an agent reads when it is refused. */
  title: z.string(),
  /** One line: what this rule catches. */
  reason: z.string(),
  /** Calls this exact matcher catches, as an agent would make them. */
  wouldStop: z.array(z.string()),
});

const IntentDraftSchema = z.object({
  rules: z.array(DraftedRuleSchema),
  /** Nearby calls the rules let through, so the person sees where the line is. */
  wouldPass: z.array(z.string()),
  /** What no pattern here catches, left to the sentence as a saved rule. */
  leftToTheRule: z.string(),
  /** At most two questions, only where the sentence is ambiguous. */
  questions: z.array(z.string()),
  /** The sentence, tidied into a rule an agent reads. */
  ruleText: z.string(),
});

type ModelIntentDraft = z.infer<typeof IntentDraftSchema>;
type ModelRule = z.infer<typeof DraftedRuleSchema>;

type DraftedIntentMatcher =
  | DraftedCommandMatcher
  | DraftedFileMatcher
  | DraftedMcpMatcher;

export interface DraftedIntentRule {
  kind: 'command' | 'file' | 'mcp';
  matcher: DraftedIntentMatcher;
  title: string;
  reason: string;
  wouldStop: string[];
}

export type GuardrailIntentDraft =
  | {
      outcome: 'rules';
      rules: DraftedIntentRule[];
      wouldPass: string[];
      leftToTheRule: string | null;
      questions: string[];
      ruleText: string;
    }
  | { outcome: 'failed' };

/** A second pass: the rules the last draft had, and what to change. */
export interface GuardrailIntentRefine {
  /** The last draft's rules, one line each, as the page showed them. */
  previous: string[];
  /** What the person wants changed, e.g. "focus on payments". */
  feedback: string;
}

interface DraftGuardrailIntentOptions {
  /** What the person typed. */
  intent: string;
  /** Set when the person asks to change a draft they have seen. */
  refine?: GuardrailIntentRefine;
  /** WHO may be named in the text this call sends. `DraftGuardrailOptions.pii`. */
  pii: PiiPosture;
  /** Meter context; omit for offline/eval calls. */
  meter?: MeterContext;
  provider?: Provider;
  model?: string;
  signal?: AbortSignal;
}

const RULE_NOUN = 'written rule';

const SYSTEM_PROMPT = `A person tells you, in one sentence, something coding agents must never do. You write the guardrails that catch the agent calls which would do it. A hook checks each guardrail on the person's machine before an agent runs a shell command, writes or reads a file, or calls an MCP tool.

There are three kinds of guardrail.

1. command: a shell call.
${COMMAND_MATCHER_LANGUAGE}

2. file: an agent's file tool.
  fileTool     "Write" (creating a file), "Edit" (changing one) or "Read". One per rule; write two rules to catch both Write and Edit.
  pathGlob     required, 1 to 20 globs. "*" is any characters but "/", "**" any directories. At most 4 wildcards per glob. Matched against the file's path, e.g. "**/.github/workflows/*.yml".
  notPathGlob  globs to leave out.
  A file guardrail sees the path only, never what is written.

3. mcp: an MCP tool call.
  mcpTool    required. The tool's own name, e.g. "create_user" (the part after mcp__<server>__).
  mcpServer  optional server name. Leave it null unless the sentence names the server: people name servers differently.

Decide:
1. Think about every way an agent could do what the sentence forbids: the main CLI, other CLIs that do the same job, single-purpose programs that do only the forbidden thing, dangerous flags on everyday commands, infrastructure tools, and files that change it on the next deploy. Write one guardrail for each way a pattern can catch exactly.
2. Catch the calls that DO the forbidden thing. If the sentence forbids changing something, reading it is allowed: "aws iam list-roles" passes, "aws iam attach-role-policy" is caught. A command matcher has no wildcards, so a forbidden family of subcommands is several rules, one per subcommand (argv ["iam","attach-role-policy"], argv ["iam","create-user"], ...). Cover the subcommands that create, attach, put, update, add or delete, the most damaging first. When they do not all fit, name the ones left out in leftToTheRule.
3. argv holds only the words typed before the flags, such as subcommands. Never put a flag ("-c", "--eval") or the text of a query, script or message in argv: the hook never reads inside a quoted argument, so a SQL statement passed to a database client cannot be caught by a pattern. Leave those to the ${RULE_NOUN} and say so in leftToTheRule.
4. When a flag is the dangerous part, put every spelling of it in anyFlags, not one spelling in flags. Most flags have a short and a long form, and some have a variant that does the same damage (for rm: "-r", "-R", "--recursive").
5. Catch the whole program only when the sentence forbids the whole program, or the program does nothing else.
6. Every literal must be something typed on the command line or in a path. Never guess an account, environment or space name.
7. Never invent a program or tool that does not exist. Use the real names.
8. At most ${MAX_INTENT_RULES} guardrails. Exact ones beat loose ones.
9. If nothing the sentence forbids can be caught by a pattern, return no guardrails.

For each guardrail also return:
- title: the sentence the agent sees when it is stopped. Say what is forbidden and why, in the person's words. At most 200 characters.
- reason: one short line, what this guardrail catches.
- wouldStop: up to ${MAX_EXAMPLES} example calls this exact guardrail catches, written as an agent would type them (a shell command, "Edit infra/iam.tf", or "MCP create_user"). Every example must be caught by this guardrail alone, under the rules above: check each one against its program, argv and flags, and leave out any you are not sure of.
Set every field a guardrail's kind does not use to null.

Also return:
- wouldPass: up to ${MAX_PASSES} nearby calls the guardrails let through on purpose, so the person sees where the line is.
- leftToTheRule: one short line naming the ways no pattern catches (scripts, SDK calls, other tools). Empty when there are none.
- questions: at most ${MAX_QUESTIONS} short questions, only when the sentence is truly ambiguous (for example, whether reading counts). Plain English, one line each. Empty when it is clear.
- ruleText: the sentence as a ${RULE_NOUN} an agent reads before it acts. Keep the person's meaning, add the reason if they gave one. One or two sentences.`;

/**
 * Draft the guardrails for one sentence. Resolves to rules or `failed` -
 * never rejects.
 */
export async function draftGuardrailsFromIntent(
  opts: DraftGuardrailIntentOptions
): Promise<GuardrailIntentDraft> {
  const provider = opts.provider ?? GUARDRAIL_DRAFT_MODEL.provider;
  // No key for the drafting model (a keyless local install): the form opens
  // empty, as on any failed draft, without a model call that cannot succeed.
  if (!isProviderAvailable(provider)) return { outcome: 'failed' };
  try {
    const { data } = await generateStructuredObject({
      provider,
      model: opts.model ?? GUARDRAIL_DRAFT_MODEL.model,
      schema: IntentDraftSchema,
      schemaName: 'GuardrailIntentDraft',
      systemPrompt: SYSTEM_PROMPT,
      prompt: intentPrompt(opts.intent, opts.refine),
      // 0, so a second click on the same sentence drafts the same rules.
      temperature: 0,
      maxTokens: DRAFT_MAX_TOKENS,
      signal: opts.signal ?? AbortSignal.timeout(DRAFT_TIMEOUT_MS),
      meter: opts.meter,
      // The sentence goes out and its words come back as titles, which are
      // stored. `generateStructuredObject` unmasks before it returns.
      pii: opts.pii,
    });
    return interpretIntent(data, opts.intent);
  } catch (error) {
    logger.warn(
      `[guardrail-intent-drafter] draft failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return { outcome: 'failed' };
  }
}

/**
 * The user message. On a second pass it carries the last draft and the
 * person's ask, so the model redrafts toward it instead of starting over.
 * The ask is data in the prompt, like the sentence: it can steer which rules
 * come back, never what the code accepts (every rule still goes through
 * `matcherOf` and is saved OBSERVING by a curator).
 */
function intentPrompt(intent: string, refine?: GuardrailIntentRefine): string {
  const sentence = `SENTENCE:\n${intent.trim()}`;
  if (!refine) return sentence;
  const previous =
    refine.previous.length > 0
      ? refine.previous.map((line) => `- ${line}`).join('\n')
      : '(none)';
  return `${sentence}

YOUR LAST DRAFT HAD THESE GUARDRAILS:
${previous}

THE PERSON READ IT AND ASKS:
${refine.feedback.trim()}

Write the whole draft again, following the ask. Keep guardrails from the last draft that still fit, drop the ones the ask rules out, and add what it asks for. The rules above still apply.`;
}

/** Non-empty trimmed strings, or undefined so the key is left off the matcher. */
function tokens(values: string[] | null): string[] | undefined {
  const kept = (values ?? []).map((v) => v.trim()).filter((v) => v !== '');
  return kept.length > 0 ? kept : undefined;
}

/** Trimmed, de-duplicated, capped lines the page shows. */
function lines(values: string[], max: number): string[] {
  const kept = values
    .map((v) => v.trim().replace(/\s+/g, ' '))
    .filter((v) => v !== '' && v.length <= MAX_LINE);
  return [...new Set(kept)].slice(0, max);
}

/** The defined entries only, so a strict schema sees no `undefined` keys. */
function defined(candidate: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(candidate).filter(([, value]) => value !== undefined)
  );
}

/** The model's matcher for one rule, if the server's own schema takes it. */
function matcherOf(rule: ModelRule): DraftedIntentMatcher | null {
  if (rule.kind === 'command') {
    const program = rule.program?.trim() ?? '';
    // A program with a space or a slash is the typed string, not a basename:
    // stored, it would match nothing while looking armed.
    if (/[\s/]/.test(program)) return null;
    // argv is the words before the flags. A flag or a quoted query in it
    // (`psql` argv ["-c","DROP"], first live run) never matches anything,
    // because the hook never reads inside an argument: a rule that looks armed
    // and stops nothing, so it is dropped here.
    const argv = tokens(rule.argv);
    if (argv?.some((token) => token.startsWith('-') || /\s/.test(token))) {
      return null;
    }
    // A flag predicate that is not a flag (`anyFlags: ["add-record"]`, live
    // run 2) is never present, so the rule never fires.
    const flagLists = [rule.flags, rule.anyFlags, rule.notFlags].map(tokens);
    if (flagLists.some((list) => list?.some((flag) => !flag.startsWith('-')))) {
      return null;
    }
    const afterToken = rule.afterToken?.trim();
    const parsed = draftedCommandMatcherSchema.safeParse(
      defined({
        program,
        argv,
        flags: flagLists[0],
        anyFlags: flagLists[1],
        notFlags: flagLists[2],
        afterToken: afterToken ? afterToken : undefined,
        minPositional: rule.minPositional ?? undefined,
      })
    );
    return parsed.success ? parsed.data : null;
  }
  if (rule.kind === 'file') {
    const parsed = draftedFileMatcherSchema.safeParse(
      defined({
        tool: rule.fileTool ?? undefined,
        pathGlob: tokens(rule.pathGlob),
        notPathGlob: tokens(rule.notPathGlob),
      })
    );
    return parsed.success ? parsed.data : null;
  }
  const mcpServer = rule.mcpServer?.trim();
  const parsed = draftedMcpMatcherSchema.safeParse(
    defined({
      mcpTool: rule.mcpTool?.trim(),
      mcpServer: mcpServer ? mcpServer : undefined,
    })
  );
  return parsed.success ? parsed.data : null;
}

/** Programs the hook unwraps before matching (COMMAND_MATCHER_LANGUAGE). */
const WRAPPERS = new Set(['npx', 'pnpx', 'bunx', 'sudo', 'env', 'timeout']);

/** A shell line as words, honouring single and double quotes. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of line.matchAll(pattern)) {
    words.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return words;
}

/** Whether `flag` is among the words, a short one also inside a cluster (`-rf`). */
function hasFlag(words: readonly string[], flag: string): boolean {
  return words.some(
    (word) =>
      word === flag ||
      word.startsWith(`${flag}=`) ||
      (/^-[A-Za-z]$/.test(flag) &&
        /^-[A-Za-z]+$/.test(word) &&
        word.includes(flag.slice(1)))
  );
}

/**
 * Whether a model-written example is one this command matcher really stops,
 * checked conservatively: it must name the program, carry argv in order and
 * meet the flag predicates.
 *
 * Models can write examples their own rule does not stop (`git push
 * --force-with-lease` under a rule needing `--force`). The page shows these as
 * "Stops:", so a false one misdescribes a guard. This is a loose re-reading of
 * the hook's rules, and that is enough: it only removes an example, never a
 * rule, so a disagreement with the hook costs one example line. `afterToken` and
 * `minPositional` are not checked.
 */
export function exampleFits(
  matcher: DraftedIntentMatcher,
  example: string
): boolean {
  if (!('program' in matcher)) return true;
  const words = shellWords(example);
  let start = 0;
  while (
    start < words.length &&
    (WRAPPERS.has(words[start]) ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]))
  ) {
    start += 1;
  }
  const program = (words[start] ?? '').split('/').pop();
  if (program !== matcher.program) return false;
  const rest = words.slice(start + 1);
  const positional = rest.filter((word) => !word.startsWith('-'));
  const argv = matcher.argv ?? [];
  const argvAt = positional.findIndex((_, index) =>
    argv.every((token, offset) => positional[index + offset] === token)
  );
  if (argv.length > 0 && argvAt === -1) return false;
  if (!(matcher.flags ?? []).every((flag) => hasFlag(rest, flag))) return false;
  const anyFlags = matcher.anyFlags ?? [];
  if (anyFlags.length > 0 && !anyFlags.some((flag) => hasFlag(rest, flag))) {
    return false;
  }
  return !(matcher.notFlags ?? []).some((flag) => hasFlag(rest, flag));
}

/** Two rules with the same predicate are one rule. */
function sameMatcher(
  a: DraftedIntentMatcher,
  b: DraftedIntentMatcher
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function interpretIntent(
  data: ModelIntentDraft,
  intent: string
): GuardrailIntentDraft {
  const rules: DraftedIntentRule[] = [];
  for (const rule of data.rules) {
    const matcher = matcherOf(rule);
    if (!matcher) {
      // No model text at all, the predicate included: a path or an argument
      // can carry a name the unmask put back. The kind and which fields were
      // set is enough to tell a prompt problem from a schema one.
      const set = Object.entries(rule)
        .filter(
          ([key, value]) =>
            value !== null &&
            !['kind', 'title', 'reason', 'wouldStop'].includes(key)
        )
        .map(([key]) => key);
      logger.warn(
        `[guardrail-intent-drafter] dropped an unusable ${rule.kind} matcher (fields set: ${set.join(', ') || 'none'})`
      );
      continue;
    }
    if (rules.some((kept) => sameMatcher(kept.matcher, matcher))) continue;
    const title =
      rule.title.trim().replace(/\s+/g, ' ').slice(0, MAX_GUARDRAIL_TITLE) ||
      intent.trim().slice(0, MAX_GUARDRAIL_TITLE);
    rules.push({
      kind: rule.kind,
      matcher,
      title,
      reason: rule.reason.trim(),
      wouldStop: lines(rule.wouldStop, MAX_EXAMPLES).filter(
        (example) => rule.kind !== 'command' || exampleFits(matcher, example)
      ),
    });
    if (rules.length === MAX_INTENT_RULES) break;
  }

  const leftToTheRule = data.leftToTheRule.trim();
  return {
    outcome: 'rules',
    rules,
    wouldPass: lines(data.wouldPass, MAX_PASSES),
    leftToTheRule: leftToTheRule ? leftToTheRule : null,
    questions: lines(data.questions, MAX_QUESTIONS),
    ruleText: data.ruleText.trim() || intent.trim(),
  };
}
