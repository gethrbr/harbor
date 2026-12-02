/**
 * Which guardrails to suggest to a workspace, from what it already wrote and built.
 *
 * Never from what anybody ran. The inputs are the workspace's rules (through
 * the drafter), the deny lists its repos commit, the package scripts that reach
 * a ready-made guardrail, and the tools its repos use.
 *
 * Pure: the service loads the rows and this decides. One command offered once,
 * whichever sources ask for it, so the card can say "your rule and your deny
 * list both ask for this".
 */
import { createHash } from 'node:crypto';

import {
  CATALOG_TOOLS,
  GUARDRAIL_CATALOG,
  type CatalogCommandMatcher,
  type CatalogEntry,
  type CatalogFileMatcher,
  type CatalogMcpMatcher,
  type CatalogSeverity,
  type CatalogTool,
  isOffered,
} from './catalog';

/** A command matcher the drafter or a deny entry produced, before it has an id. */
interface SuggestedCommandShape {
  readonly program: string;
  readonly argv?: readonly string[];
  readonly flags?: readonly string[];
  readonly anyFlags?: readonly string[];
  readonly notFlags?: readonly string[];
  readonly afterToken?: string;
  readonly minPositional?: number;
}

/** What the CLI's repo scan reports about one repo. Validated on the way in. */
export interface RepoGuardrailFacts {
  readonly tools: readonly CatalogTool[];
  readonly scripts: readonly {
    readonly file: string;
    readonly name: string;
    readonly command: string;
    readonly catalogId: string;
  }[];
  readonly denies: readonly {
    readonly agent: 'claude';
    readonly entry: string;
    readonly command: string;
    readonly catalogId?: string;
    readonly matcher?: SuggestedCommandShape;
  }[];
}

export type SuggestionSource =
  | {
      readonly kind: 'rule';
      readonly conventionId: string;
      readonly body: string;
      /** The rule's first Space, when it is filed in one. The guardrail is created there. */
      readonly spaceId: string | null;
      /**
       * The words a person stated the rule in,
       * and who, when they said it to their agent. The suggestion's evidence;
       * never stored on the guardrail (`storedSources` keeps no text).
       */
      readonly statedBy?: string | null;
      readonly saidBy?: {
        readonly name: string | null;
        readonly email: string;
      } | null;
    }
  | {
      readonly kind: 'deny';
      readonly originUrl: string;
      readonly agent: 'claude';
      readonly entry: string;
    }
  | {
      readonly kind: 'script';
      readonly originUrl: string;
      readonly file: string;
      readonly name: string;
      readonly command: string;
    }
  | {
      readonly kind: 'catalog';
      readonly originUrls: readonly string[];
      readonly tools: readonly CatalogTool[];
    };

type SuggestedMatcher =
  | (SuggestedCommandShape & { readonly id: string })
  | CatalogCommandMatcher
  | CatalogFileMatcher
  | CatalogMcpMatcher;

export interface GuardrailSuggestion {
  /** Stable identity: the catalog id, `rule:<conventionId>` or `deny:<command>`. */
  readonly key: string;
  readonly command: string;
  /** What the guardrail's title will be: what a developer reads when it stops them. */
  readonly title: string;
  readonly severity: CatalogSeverity;
  readonly catalogId: string | null;
  readonly matcher: SuggestedMatcher;
  readonly remedy: { readonly run: string; readonly does: string } | null;
  /** The workspace's own work first (rule, deny, script), then the catalog fit, if any. */
  readonly sources: readonly SuggestionSource[];
  /** Whether anything the workspace wrote or built asks for it, beyond the catalog fitting. */
  readonly fromWorkspace: boolean;
}

export interface SuggestionInputs {
  readonly repos: readonly {
    readonly originUrl: string;
    readonly facts: RepoGuardrailFacts | null;
  }[];
  /** Live rules the drafter turned into a command matcher, with the title already chosen. */
  readonly drafts: readonly {
    readonly conventionId: string;
    readonly body: string;
    readonly spaceId: string | null;
    readonly matcher: SuggestedCommandShape;
    readonly title: string;
    /** The person's words, when they stated the rule to their agent. */
    readonly statedBy?: string | null;
    readonly saidBy?: {
      readonly name: string | null;
      readonly email: string;
    } | null;
  }[];
  /** Every guardrail the workspace already has, readable or not: a covered command is not offered twice. */
  readonly existing: readonly {
    readonly matcher: unknown;
    readonly conventionId: string | null;
  }[];
  readonly dismissed: ReadonlySet<string>;
}

const SEVERITY_RANK: Record<CatalogSeverity, number> = {
  irreversible: 0,
  risky: 1,
  low: 2,
};

const sorted = (xs: readonly string[] | undefined): string[] =>
  [...(xs ?? [])].sort();

/**
 * One string per thing a matcher catches, so two sources asking for the same
 * command merge. `minPositional` and `targetClass` narrow a matcher without
 * changing which command it is about, so they are left out.
 */
export function shapeKey(matcher: unknown): string | null {
  if (matcher === null || typeof matcher !== 'object') return null;
  const m = matcher as Record<string, unknown>;
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  if (typeof m.program === 'string' && m.program !== '') {
    return [
      'cmd',
      m.program,
      list(m.argv).join(' '),
      sorted(list(m.flags)).join(' '),
      sorted(list(m.anyFlags)).join(' '),
      sorted(list(m.notFlags)).join(' '),
      typeof m.afterToken === 'string' ? m.afterToken : '',
    ].join('|');
  }
  if (Array.isArray(m.pathGlob)) {
    return ['file', sorted(list(m.pathGlob)).join(' ')].join('|');
  }
  // An MCP rule is about one tool, whichever server it was installed under.
  if (typeof m.mcpTool === 'string' && m.mcpTool !== '') {
    return ['mcp', m.mcpTool, m.writesSql === true ? 'writes' : ''].join('|');
  }
  return null;
}

/**
 * An MCP entry is offered in the library and never
 * suggested from a repo's tools. The scan reads committed files, and which MCP
 * servers a person installed lives in their own agent config, not in the repo, so
 * "your repo is on GitHub" says nothing about whether the GitHub MCP server is in use.
 */
function isMcpEntry(entry: CatalogEntry): boolean {
  return 'mcpTool' in entry.matcher;
}

/** How a command matcher reads on a card. */
export function commandOf(shape: SuggestedCommandShape): string {
  return [
    shape.program,
    ...(shape.argv ?? []),
    ...(shape.flags ?? []),
    ...(shape.anyFlags?.slice(0, 1) ?? []),
    ...(shape.afterToken ? [shape.afterToken] : []),
  ].join(' ');
}

/**
 * An id for a guardrail that is not a built-in. Readable, because it is what a
 * refusal names, and suffixed with a hash so two commands that slug the same
 * cannot collide on the workspace's one-id-per-rule check.
 */
export function suggestedMatcherId(shape: SuggestedCommandShape): string {
  const slug = commandOf(shape)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const hash = createHash('sha256')
    .update(shapeKey(shape) ?? slug)
    .digest('hex')
    .slice(0, 6);
  return `${slug || 'command'}-${hash}`;
}

function hostOf(originUrl: string): string {
  try {
    return new URL(originUrl).host;
  } catch {
    return '';
  }
}

/** The tools one repo uses: what its scan reported, plus what its origin says on its own. */
export function repoTools(
  repo: SuggestionInputs['repos'][number]
): Set<CatalogTool> {
  const tools = new Set<CatalogTool>(
    (repo.facts?.tools ?? []).filter((t): t is CatalogTool =>
      (CATALOG_TOOLS as readonly string[]).includes(t)
    )
  );
  if (hostOf(repo.originUrl) === 'github.com') tools.add('github');
  return tools;
}

interface Building {
  shape: string;
  catalog: CatalogEntry | null;
  matcher: SuggestedMatcher;
  command: string;
  denyTitle: string | null;
  sources: SuggestionSource[];
}

export function buildSuggestions(
  inputs: SuggestionInputs
): GuardrailSuggestion[] {
  const byShape = new Map<string, Building>();
  const catalogByShape = new Map<string, CatalogEntry>();
  for (const entry of GUARDRAIL_CATALOG) {
    const key = shapeKey(entry.matcher);
    if (key !== null) catalogByShape.set(key, entry);
  }
  const catalogById = new Map(GUARDRAIL_CATALOG.map((e) => [e.matcher.id, e]));

  const slot = (
    shape: string,
    make: () => Omit<Building, 'shape' | 'sources'>
  ): Building => {
    const found = byShape.get(shape);
    if (found) return found;
    const built: Building = { shape, sources: [], ...make() };
    byShape.set(shape, built);
    return built;
  };
  const catalogSlot = (entry: CatalogEntry): Building =>
    slot(shapeKey(entry.matcher) ?? entry.matcher.id, () => ({
      catalog: entry,
      matcher: entry.matcher,
      command: entry.command,
      denyTitle: null,
    }));

  // 1. Rules the drafter bound to a command.
  for (const draft of inputs.drafts) {
    const shape = shapeKey(draft.matcher);
    if (shape === null) continue;
    const entry = catalogByShape.get(shape);
    const building = entry
      ? catalogSlot(entry)
      : slot(shape, () => ({
          catalog: null,
          matcher: { ...draft.matcher, id: suggestedMatcherId(draft.matcher) },
          command: commandOf(draft.matcher),
          denyTitle: null,
        }));
    building.sources.push({
      kind: 'rule',
      conventionId: draft.conventionId,
      body: draft.body,
      spaceId: draft.spaceId,
      ...(draft.statedBy
        ? { statedBy: draft.statedBy, saidBy: draft.saidBy ?? null }
        : {}),
    });
  }

  // 2. What each repo commits: deny entries and scripts.
  for (const repo of inputs.repos) {
    for (const deny of repo.facts?.denies ?? []) {
      const entry = deny.catalogId
        ? catalogById.get(deny.catalogId)
        : undefined;
      let building: Building | null = null;
      if (entry) {
        building = catalogSlot(entry);
      } else if (deny.matcher) {
        const shape = shapeKey(deny.matcher);
        if (shape === null) continue;
        const matched = catalogByShape.get(shape);
        const denied = deny.matcher;
        const runs = commandOf(denied);
        // Live sim: a denied script call is matched by what it runs,
        // so the title names both, or an agent that typed `yarn seed` reads
        // a deny the settings never say.
        const said =
          deny.command === runs
            ? `\`${runs}\``
            : `\`${deny.command}\`, which runs \`${runs}\``;
        building = matched
          ? catalogSlot(matched)
          : slot(shape, () => ({
              catalog: null,
              matcher: { ...denied, id: suggestedMatcherId(denied) },
              command: runs,
              denyTitle: `This repo's Claude settings deny ${said}.`,
            }));
      }
      if (building === null) continue;
      building.sources.push({
        kind: 'deny',
        originUrl: repo.originUrl,
        agent: deny.agent,
        entry: deny.entry,
      });
    }
    for (const script of repo.facts?.scripts ?? []) {
      const entry = catalogById.get(script.catalogId);
      if (!entry) continue;
      catalogSlot(entry).sources.push({
        kind: 'script',
        originUrl: repo.originUrl,
        file: script.file,
        name: script.name,
        command: script.command,
      });
    }
  }

  // 3. The catalog, where a repo uses the tool an entry is about.
  const tools = inputs.repos.map((repo) => ({
    originUrl: repo.originUrl,
    tools: repoTools(repo),
  }));
  for (const entry of GUARDRAIL_CATALOG) {
    if (!isOffered(entry) || isMcpEntry(entry)) continue;
    const fitting = tools.filter(
      (repo) =>
        entry.fits.length === 0 || entry.fits.some((t) => repo.tools.has(t))
    );
    if (fitting.length === 0) continue;
    const matched = entry.fits.filter((t) =>
      fitting.some((repo) => repo.tools.has(t))
    );
    catalogSlot(entry).sources.push({
      kind: 'catalog',
      originUrls: fitting.map((repo) => repo.originUrl),
      tools: matched,
    });
  }

  // 4. Drop what is already a guardrail, cited by one, or turned down.
  const coveredShapes = new Set<string>();
  const coveredIds = new Set<string>();
  const citedRules = new Set<string>();
  for (const guardrail of inputs.existing) {
    const shape = shapeKey(guardrail.matcher);
    if (shape !== null) coveredShapes.add(shape);
    const id = (guardrail.matcher as { id?: unknown } | null)?.id;
    if (typeof id === 'string') coveredIds.add(id);
    if (guardrail.conventionId) citedRules.add(guardrail.conventionId);
  }

  const out: GuardrailSuggestion[] = [];
  for (const building of byShape.values()) {
    if (coveredShapes.has(building.shape)) continue;
    if (building.catalog && coveredIds.has(building.catalog.matcher.id))
      continue;

    const sources = building.sources.filter(
      (s) => !(s.kind === 'rule' && citedRules.has(s.conventionId))
    );
    if (sources.length === 0) continue;

    const rule = sources.find((s) => s.kind === 'rule');
    const deny = sources.find((s) => s.kind === 'deny');
    const key = building.catalog
      ? building.catalog.matcher.id
      : rule?.kind === 'rule'
        ? `rule:${rule.conventionId}`
        : `deny:${building.command}`;
    if (inputs.dismissed.has(key)) continue;

    const fromWorkspace = sources.some((s) => s.kind !== 'catalog');
    const severity = building.catalog?.severity ?? 'risky';
    // A command we rate low is offered only when the workspace's own work asks for it.
    if (!fromWorkspace && severity === 'low') continue;

    const draftTitle =
      rule?.kind === 'rule'
        ? inputs.drafts.find((d) => d.conventionId === rule.conventionId)?.title
        : undefined;
    const title =
      draftTitle ??
      (deny && !building.catalog ? building.denyTitle : null) ??
      building.catalog?.why ??
      building.command;

    out.push({
      key,
      command: building.command,
      title,
      severity,
      catalogId: building.catalog?.matcher.id ?? null,
      matcher: building.matcher,
      remedy: building.catalog?.remedy ?? null,
      sources: [
        ...sources.filter((s) => s.kind !== 'catalog'),
        ...sources.filter((s) => s.kind === 'catalog'),
      ],
      fromWorkspace,
    });
  }

  const catalogIndex = new Map(
    GUARDRAIL_CATALOG.map((e, i) => [e.matcher.id, i])
  );
  const ownCount = (s: GuardrailSuggestion): number =>
    s.sources.filter((src) => src.kind !== 'catalog').length;
  return out.sort(
    (a, b) =>
      Number(b.fromWorkspace) - Number(a.fromWorkspace) ||
      ownCount(b) - ownCount(a) ||
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (catalogIndex.get(a.catalogId ?? '') ?? 999) -
        (catalogIndex.get(b.catalogId ?? '') ?? 999) ||
      a.key.localeCompare(b.key)
  );
}

/**
 * Whether a rule's text could be about a command at all, before a model is asked.
 *
 * A cheap gate in front of a model call that costs money. Most live rules are about code and
 * process; asking the drafter about every one would spend a model call per rule
 * to learn that. A rule names a program somewhere in its text, or puts
 * something in backticks, or the drafter is not asked. The drafter still refuses
 * a rule that names a program without forbidding it.
 */
// No English words: `make`, `go`, `find`, `kill` and `node` would let
// "make sure" and "go through" past the gate and spend a call each.
const PROGRAMS = [
  'git',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'deno',
  'docker',
  'kubectl',
  'helm',
  'terraform',
  'tofu',
  'pulumi',
  'prisma',
  'psql',
  'pg_dump',
  'pg_restore',
  'dropdb',
  'mysql',
  'redis-cli',
  'mongosh',
  'rm',
  'rmdir',
  'chmod',
  'chown',
  'sudo',
  'pkill',
  'xargs',
  'curl',
  'wget',
  'ssh',
  'scp',
  'rsync',
  'gh',
  'aws',
  'gcloud',
  'gsutil',
  'heroku',
  'vercel',
  'netlify',
  'flyctl',
  'firebase',
  'supabase',
  'wrangler',
  'cargo',
  'pip',
  'poetry',
  'gradle',
  'mvn',
];
const PROGRAM_WORD = new RegExp(
  `(^|[^\\w-])(${PROGRAMS.map((p) => p.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|')})(?=$|[^\\w-])`,
  'i'
);
const BACKTICKED = /`[^`\n]+`/;

export function mightNameACommand(body: string): boolean {
  return BACKTICKED.test(body) || PROGRAM_WORD.test(body);
}
