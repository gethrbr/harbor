/**
 * The tool-choice check: two rules that name different tools for one job.
 *
 * Runs on this machine with no model and no key. "Tests run on vitest"
 * against "Run the tests with jest" has no negation in it, so the word and
 * negation scoring misses it; a table of tools that compete for one job
 * catches it.
 *
 * A rule chooses a tool when it names it as a choice ("use pnpm", "run the
 * tests with jest"), in a clause that always applies (no "if" or "when"),
 * and does not turn it down ("never npm install", "pnpm (not npm)", "npm
 * install is forbidden"). A tool in an example command is not a choice. A
 * rule that names two tools for the same job without turning one down
 * compares them or notes a move from one to the other, so it chooses neither.
 */
import type { KnowledgeItem } from './contract';
import { sameScope } from './similarity';

interface Tool {
  name: string;
  pattern: RegExp;
}

export interface Job {
  /** The job in plain words, as it reads after "disagree on": "running tests". */
  label: string;
  tools: Tool[];
}

function tool(
  name: string,
  pattern: RegExp = new RegExp(`\\b${name}\\b`, 'i')
): Tool {
  return { name, pattern };
}

/**
 * Tools that compete for one job. A tool may sit in two jobs (biome lints
 * and formats). Only pairs that a repo really picks one of belong here:
 * eslint and prettier work together, so they are in different jobs.
 */
export const JOBS: readonly Job[] = [
  {
    label: 'running tests',
    tools: [
      tool('vitest'),
      tool('jest'),
      tool('mocha'),
      tool('ava'),
      tool('node:test', /\bnode:test\b|\bnode --test\b/i),
    ],
  },
  {
    label: 'installing packages',
    tools: [tool('pnpm'), tool('npm'), tool('yarn'), tool('bun')],
  },
  {
    label: 'checking code',
    tools: [tool('eslint'), tool('biome'), tool('oxlint')],
  },
  {
    label: 'formatting code',
    tools: [tool('prettier'), tool('biome'), tool('dprint')],
  },
  {
    label: 'talking to the database',
    tools: [
      tool('prisma'),
      tool('drizzle'),
      tool('typeorm'),
      tool('sequelize'),
      tool('mikro-orm', /\bmikro-?orm\b/i),
    ],
  },
  {
    label: 'browser tests',
    tools: [tool('playwright'), tool('cypress')],
  },
  {
    label: 'app state',
    tools: [
      tool('redux'),
      tool('zustand'),
      tool('mobx'),
      tool('jotai'),
      tool('recoil'),
    ],
  },
  {
    label: 'checking input',
    tools: [tool('zod'), tool('yup'), tool('joi'), tool('valibot')],
  },
  // Style choices: a repo indents one way and quotes one way.
  {
    label: 'indentation',
    tools: [
      tool('tabs', /\btabs?\b/i),
      tool('two spaces', /\b(?:two|2)[- ]spaces?\b/i),
      tool('four spaces', /\b(?:four|4)[- ]spaces?\b/i),
      // "spaces" alone, not the end of "two spaces".
      tool('spaces', /(?<!\b(?:two|2|four|4)[- ])\bspaces\b/i),
    ],
  },
  {
    label: 'quotes',
    tools: [
      tool('single quotes', /\bsingle[- ]quotes?\b/i),
      tool('double quotes', /\bdouble[- ]quotes?\b/i),
    ],
  },
];

/**
 * A Node version the rule states as the project's own: "uses Node 22",
 * "runs on Node 24", "Node 20 is the supported runtime". A version named in
 * passing ("Node 20 fetch cannot use the proxy") is not one.
 */
const NODE_STATED =
  /\b(?:use|uses|using|requires?|supports?|targets?|runs? on|pinned to|built for)\s+node(?:\.?js)?\s+v?(\d{1,2})\b|\bnode(?:\.?js)?\s+v?(\d{1,2})\s+(?:is|as)\s+(?:the\s+|our\s+)?(?:supported|required|minimum|runtime|default|target)\b/gi;
const RUNTIME_JOB = 'the Node version';

/** Each Node major version the text states as the project's own, with where it is. */
export function statedNodeVersions(
  text: string
): { version: string; index: number }[] {
  return [...text.matchAll(NODE_STATED)].map((m) => ({
    version: m[1] ?? m[2] ?? '',
    index: m.index ?? 0,
  }));
}

/**
 * What must come right before a tool for the rule to choose it: "use pnpm",
 * "run the tests with jest", "tests run on vitest", "package manager:
 * pnpm". A tool in a command shown as an example ("Run linter: npm run
 * lint") is not a choice.
 */
const CHOICE_CUE =
  /\b(?:use|uses|using|prefer|prefers|with|via|on|by|manager|runner|framework|library|orm|choose|pick|default to|switch(?:ed)? to|standardi[sz]e on)\s*[:=]?\s*[`'"*]*\s*$/i;
/** Or right after it: "pnpm for installs", "vitest is our test runner". */
const CHOICE_AFTER = /^[`'"*]*\s+(?:for|is (?:the|our))\b/i;
/**
 * A clause that only applies sometimes chooses nothing: "if the project uses
 * bun". A sentence that opens with one is skipped whole, its "then" part too:
 * "When you touch the API, use zod".
 */
const CONDITIONAL = /^\W*(?:if|when|whenever|unless)\b/i;
/** Sentence breaks, so a condition does not reach into the next sentence. */
const SENTENCE = /[.;!?\n]+/;

/** Words that turn down the tools after them in the same clause. */
const NEGATE_AFTER =
  /\b(?:never|not|no|don't|do not|dont|avoid|instead of|rather than|over|without|stop using|no longer|used to|previously|formerly|legacy|off|away from)\b/i;
/** Words that turn down the tools before them in the same clause. */
const NEGATE_BEFORE =
  /\b(?:forbidden|banned|not allowed|disallowed|deprecated|removed|is gone)\b/i;
/** Clause breaks. A comma or a bracket starts a new thought: "pnpm (not npm, not yarn)". */
const CLAUSE = /[.;!?()\n,]+/;

interface Mention {
  index: number;
  length: number;
  tool: string;
}

function mentions(clause: string, pattern: RegExp, name: string): Mention[] {
  const flags = pattern.flags.includes('g')
    ? pattern.flags
    : `${pattern.flags}g`;
  const found: Mention[] = [];
  for (const match of clause.matchAll(new RegExp(pattern.source, flags))) {
    found.push({
      index: match.index ?? 0,
      length: match[0].length,
      tool: name,
    });
  }
  return found;
}

/** Whether a mention at `index` is turned down in its clause. */
function turnedDown(clause: string, index: number): boolean {
  const before = clause.slice(0, index);
  const after = clause.slice(index);
  return NEGATE_AFTER.test(before) || NEGATE_BEFORE.test(after);
}

/** Whether the mention at `index`, `length` long, is said as a choice. */
function saidAsChoice(clause: string, index: number, length: number): boolean {
  return (
    CHOICE_CUE.test(clause.slice(Math.max(0, index - 40), index)) ||
    CHOICE_AFTER.test(clause.slice(index + length))
  );
}

/** The tool a rule chooses for each job it names, by job label. */
export function choices(text: string): Map<string, string> {
  const chosen = new Map<string, Set<string>>();
  const pick = (job: string, name: string): void => {
    const set = chosen.get(job) ?? new Set<string>();
    set.add(name);
    chosen.set(job, set);
  };
  const clauses = text
    .split(SENTENCE)
    .filter((sentence) => !CONDITIONAL.test(sentence))
    .flatMap((sentence) => sentence.split(CLAUSE))
    .filter((clause) => !CONDITIONAL.test(clause));
  for (const clause of clauses) {
    for (const job of JOBS) {
      for (const t of job.tools) {
        for (const m of mentions(clause, t.pattern, t.name)) {
          if (turnedDown(clause, m.index)) continue;
          if (!saidAsChoice(clause, m.index, m.length)) continue;
          pick(job.label, m.tool);
        }
      }
    }
    for (const stated of statedNodeVersions(clause)) {
      if (!turnedDown(clause, stated.index))
        pick(RUNTIME_JOB, `Node ${stated.version}`);
    }
  }
  const result = new Map<string, string>();
  for (const [job, tools] of chosen) {
    // Two tools chosen for one job: a comparison or a move, not a choice.
    if (tools.size === 1) result.set(job, [...tools][0]!);
  }
  return result;
}

export interface ToolClash {
  a: KnowledgeItem;
  b: KnowledgeItem;
  /** Each job the two rules disagree on, with the tool each chose. */
  jobs: { label: string; a: string; b: string }[];
}

/**
 * Pairs of rules that choose different tools for a job, in one repo. When a
 * rule disagrees with several others on the same job, one pair stands for
 * it: a pair is kept only if it shows a rule on a job no kept pair already
 * shows it on. Pairs that disagree on more jobs come first.
 */
export function toolClashes(items: readonly KnowledgeItem[]): ToolClash[] {
  // Rules only: a skill describes itself, and a memory note is something a
  // agent wrote down, not a tool the person chose.
  const eligible = items.filter(
    (i) =>
      i.source.kind !== 'skill' &&
      i.source.kind !== 'claude-memory' &&
      i.source.kind !== 'codex-memory' &&
      i.text.trim().length > 0
  );
  const picks = eligible.map((i) => choices(i.text));
  const all: ToolClash[] = [];
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i]!;
      const b = eligible[j]!;
      if (!sameScope(a, b)) continue;
      const jobs: ToolClash['jobs'] = [];
      for (const [label, toolA] of picks[i]!) {
        const toolB = picks[j]!.get(label);
        if (toolB !== undefined && toolB !== toolA)
          jobs.push({ label, a: toolA, b: toolB });
      }
      if (jobs.length > 0) all.push({ a, b, jobs });
    }
  }
  all.sort((x, y) => y.jobs.length - x.jobs.length);
  const shown = new Set<string>();
  const kept: ToolClash[] = [];
  for (const clash of all) {
    const repo = clash.a.repoId ?? clash.b.repoId ?? '';
    const keys = clash.jobs.flatMap((job) => [
      `${repo}|${job.label}|${clash.a.id}`,
      `${repo}|${job.label}|${clash.b.id}`,
    ]);
    const fresh = clash.jobs.some(
      (job) =>
        !shown.has(`${repo}|${job.label}|${clash.a.id}`) &&
        !shown.has(`${repo}|${job.label}|${clash.b.id}`)
    );
    if (!fresh) continue;
    for (const key of keys) shown.add(key);
    kept.push(clash);
  }
  return kept;
}
