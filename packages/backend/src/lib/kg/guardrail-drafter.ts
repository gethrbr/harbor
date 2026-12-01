/**
 * "Enforce this": one saved rule becomes the command matcher a guardrail would
 * carry, or `unbindable`, for a curator to read, edit and save.
 *
 * This module never decides anything. Its output prefills the guardrail
 * form; nothing it returns refuses a command until a curator saves the rule
 * (which creates it observing) and later arms it on the row. A matcher is
 * written once, by a model, then frozen: one call per click, and the frozen
 * artifact is whatever the human saved.
 *
 * It never drafts a remedy. The "run instead" text is a command an agent
 * will execute when it is refused, so a model-written one is a model choosing
 * what runs on a person's machine. The schema has no field for it.
 *
 * Most rules are unbindable, and that is normal. The page only offers the item
 * on rules that name a command in backticks; this module still answers for any
 * text it is handed.
 *
 * It never rejects. A model error, a timeout, or a draft that fails the
 * matcher schema all return `{ outcome: 'failed' }`, and the form opens with the
 * pattern empty: a curator who could author this rule by hand must not be
 * blocked by an assist that had a bad minute.
 *
 * DB-free and pure, like `merge-drafter.ts`, so it is testable on rule text alone.
 */
import {
  generateStructuredObject,
  isProviderAvailable,
  type MeterContext,
  type Provider,
  type PiiPosture,
} from '@harbor/ai';
import { z } from 'zod';

import { GUARDRAIL_DRAFT_MODEL } from '@/lib/constants/kg-models';
import logger from '@/lib/utils/logger';
import {
  draftedCommandMatcherSchema,
  type DraftedCommandMatcher,
} from '@/lib/validations/guardrail.validation';

/** One call behind one click; a slow draft is worse than an empty form. */
const DRAFT_TIMEOUT_MS = 30_000;

/** A matcher and two short sentences. Generous, so the JSON never truncates. */
const DRAFT_MAX_TOKENS = 800;

/** `Guardrail.title` is VarChar(200). */
export const MAX_GUARDRAIL_TITLE = 200;

/**
 * `.nullable()`, never `.optional()`: OpenAI's strict `response_format` 400s
 * a schema whose `required` does not list every key. `MergedRuleSchema`.
 */
const GuardrailDraftSchema = z.object({
  /** False when the rule does not forbid one specific shell command. */
  bindable: z.boolean(),
  program: z.string().nullable(),
  argv: z.array(z.string()).nullable(),
  flags: z.array(z.string()).nullable(),
  anyFlags: z.array(z.string()).nullable(),
  notFlags: z.array(z.string()).nullable(),
  afterToken: z.string().nullable(),
  minPositional: z.number().int().nullable(),
  /** The sentence an agent reads when it is refused, in the rule's words. */
  title: z.string().nullable(),
  /** One line: what the matcher catches, or why there is none. */
  reason: z.string(),
});

type ModelDraft = z.infer<typeof GuardrailDraftSchema>;

export type GuardrailDraft =
  | {
      outcome: 'matcher';
      matcher: DraftedCommandMatcher;
      title: string | null;
      reason: string;
    }
  | { outcome: 'unbindable'; reason: string }
  | { outcome: 'failed' };

export interface DraftGuardrailOptions {
  /** The rule's full text. */
  ruleBody: string;
  /**
   * WHO may be named in the text this call sends. Required, with no default,
   * for the reason `LLMRequest.pii` is. Build it with `workspacePii(workspaceId)`.
   */
  pii: PiiPosture;
  /** Meter context; omit for offline/eval calls. */
  meter?: MeterContext;
  provider?: Provider;
  model?: string;
  signal?: AbortSignal;
}

/**
 * The matcher language, after `MATCHER_LANGUAGE` in `packages/cli/src/guardrail-prompt.mjs`,
 * which quotes `_guardrail.mjs`. A second copy, kept short: the backend
 * cannot import the CLI, and the hook is what this text has to agree with.
 *
 * Shared with the sentence drafter (`guardrail-intent-drafter.ts`), so the two
 * never describe the matcher differently.
 */
export const COMMAND_MATCHER_LANGUAGE = `A matcher is compared against the RESOLVED program and arguments of a shell call, never the typed string. Before matching, the hook unwraps \`npx\`, \`pnpx\`, \`bunx\`, \`sudo\`, \`env\`, \`VAR=x\`, \`cd X &&\`, \`bash -c\`, \`xargs\` and \`timeout\`, so \`npx prisma migrate reset\` has program "prisma" and argv starting "migrate", "reset", and \`xargs git rm\` has program "git". A package script call is checked twice: as typed, so \`npm run db:reset -- --force\` has program "npm" and argv starting "run", "db:reset" with "--force" among its flags, and as the commands inside the script, with the arguments typed after the script name appended.

Fields:
  program        required. The executable's basename, e.g. "git".
  argv           consecutive tokens starting at the first NON-FLAG argument, e.g. ["migrate","reset"]. {program:"git", argv:["push"]} also matches \`git -C x push\`.
  flags          every one must be present. "-r" also matches inside a cluster such as "-rf".
  anyFlags       at least one must be present.
  notFlags       none may be present.
  afterToken     a literal that must appear somewhere after argv (e.g. "--").
  minPositional  how many non-flag arguments must follow afterToken, or argv when there is none. It separates \`git checkout -- a b\` from \`git checkout -b feat/x\`.
Matching is case-sensitive. There are no regexes and no wildcards.`;

/** Turns one saved rule into one command matcher. */
const RULE_NOUN = 'saved rule';

const SYSTEM_PROMPT = `You turn ONE ${RULE_NOUN} into a guardrail matcher: a pattern a hook checks before a coding agent runs a shell command, so the command the rule forbids can be counted and, once a person arms it, refused.

${COMMAND_MATCHER_LANGUAGE}

Decide:
1. bindable is true ONLY when the rule FORBIDS or restricts running a specific shell command an agent could type. A rule that tells you to run something, or explains what a command does, forbids nothing: unbindable. Rules about code style, naming, design, process, people, reviews, files' contents, or architecture are unbindable, even when they mention a tool.
2. When the rule says "run X instead of Y" or "use X, never Y", the matcher catches Y, the forbidden one. Never X.
3. Use the narrowest matcher that catches exactly what the rule forbids. Catch the whole program (program alone) only when the rule forbids the whole program.
4. Require only the flags that make the command do the damage the rule is about. A flag that only silences a prompt or changes output is not one of them.
5. Most flags have other spellings (a short and a long form, upper and lower case). When a flag is the dangerous part, put every spelling of it in anyFlags, not one spelling in flags.
6. Every literal you set (argv tokens, afterToken) must be something typed on the command line. A database, environment, branch or directory the rule names as context is usually not in the command: leave it out rather than guess where it is typed.
7. When the rule names the command only by a fragment, infer the program only if the rule makes it unambiguous ("never \`db push\`" in a rule about Prisma is prisma db push). Otherwise unbindable.
8. When the rule names a package script call, match it as typed: program is the launcher the rule names, argv is the words up to and including the script name, and the arguments after it are flags, leaving out a bare "--" separator. Say in the reason that the same script run through another launcher (\`yarn db:reset\`, \`pnpm db:reset\`) is not caught.
9. When the rule forbids several different commands, match the one it is mainly about and say in the reason which others it leaves out.
10. Never invent a command the rule does not name.

Also return:
- title: the sentence the agent sees when it is refused. Use the rule's own words and keep its reason, because the agent already knows what it typed; what it lacks is why. At most 200 characters, no preamble. null when unbindable.
- reason: one short line. For a matcher, what it catches in plain words, and nothing else. When unbindable, why.
Set every matcher field you do not use to null.`;

/**
 * Draft the matcher for one rule. Resolves to a matcher, `unbindable`, or
 * `failed` - never rejects.
 */
export async function draftGuardrailMatcher(
  opts: DraftGuardrailOptions
): Promise<GuardrailDraft> {
  const provider = opts.provider ?? GUARDRAIL_DRAFT_MODEL.provider;
  // No key for the drafting model (a keyless local install): the form opens
  // empty, as on any failed draft, without a model call that cannot succeed.
  if (!isProviderAvailable(provider)) return { outcome: 'failed' };
  try {
    const { data } = await generateStructuredObject({
      provider,
      model: opts.model ?? GUARDRAIL_DRAFT_MODEL.model,
      schema: GuardrailDraftSchema,
      schemaName: 'GuardrailDraft',
      systemPrompt: SYSTEM_PROMPT,
      prompt: `RULE:\n${opts.ruleBody.trim()}`,
      // 0, so a second click on the same rule drafts the same matcher.
      temperature: 0,
      maxTokens: DRAFT_MAX_TOKENS,
      signal: opts.signal ?? AbortSignal.timeout(DRAFT_TIMEOUT_MS),
      meter: opts.meter,
      // The rule goes out and its words come back as the guardrail's title,
      // which is stored. `generateStructuredObject` unmasks before it returns.
      pii: opts.pii,
    });
    return interpret(data);
  } catch (error) {
    logger.warn(
      `[guardrail-drafter] draft failed, the form opens empty: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return { outcome: 'failed' };
  }
}

/** Non-empty trimmed tokens, or undefined so the key is left off the matcher. */
function tokens(values: string[] | null): string[] | undefined {
  const kept = (values ?? []).map((v) => v.trim()).filter((v) => v !== '');
  return kept.length > 0 ? kept : undefined;
}

function interpret(data: ModelDraft): GuardrailDraft {
  const reason = data.reason.trim();
  if (!data.bindable) {
    return {
      outcome: 'unbindable',
      reason: reason || 'This rule does not name a command to stop.',
    };
  }

  const program = data.program?.trim() ?? '';
  const afterToken = data.afterToken?.trim();
  const candidate = {
    program,
    argv: tokens(data.argv),
    flags: tokens(data.flags),
    anyFlags: tokens(data.anyFlags),
    notFlags: tokens(data.notFlags),
    afterToken: afterToken ? afterToken : undefined,
    minPositional: data.minPositional ?? undefined,
  };
  const parsed = draftedCommandMatcherSchema.safeParse(
    Object.fromEntries(
      Object.entries(candidate).filter(([, value]) => value !== undefined)
    )
  );
  // A program with a space or a slash in it is the typed string, not a
  // basename: it would be stored and match nothing, the worst state a rule
  // can be in, because it looks armed.
  if (!parsed.success || /[\s/]/.test(program)) {
    logger.warn(
      `[guardrail-drafter] the model's matcher was not usable: ${JSON.stringify(candidate)}`
    );
    return { outcome: 'failed' };
  }

  const title = data.title?.trim().slice(0, MAX_GUARDRAIL_TITLE) || null;
  return { outcome: 'matcher', matcher: parsed.data, title, reason };
}
