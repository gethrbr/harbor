import { STORED_GH_MERGE_BYPASS_ID } from '@/lib/kg/stored-values';
/**
 * The ready-made guardrails, as the server offers them.
 *
 * A catalog, never a default. A built-in does nothing on a machine until the
 * workspace creates a guardrail carrying its id. This list is the library on
 * /guardrails, whole, and the suggestions offer the part of it that fits the
 * tools the repos actually use (`fits`).
 *
 * Every `matcher` here must equal the CLI's built-in of the same id
 * (`CANDIDATES` in `packages/cli/src/hooks/_guardrail.mjs`, `FILE_CANDIDATES` in
 * `_file-guardrail.mjs`). A guardrail created from this list syncs down with
 * this matcher, and the machine compares it to the resolved command. The parity
 * test `guardrail-catalog-parity.test.ts` loads the CLI modules and fails on any
 * drift, in either direction.
 *
 * There are no `seen` counts. The CLI's counts come from one machine's history
 * and mean nothing about another repo.
 */

/** A tool a repo can be seen to use, from its committed files. Sent by the CLI scan. */
export const CATALOG_TOOLS = [
  'prisma',
  'prisma-migrations',
  'compose',
  'docker',
  'kubernetes',
  'terraform',
  'aws',
  'postgres',
  'npm-package',
  'git-hooks',
  'github',
  'github-workflows',
  'dotenv',
] as const;
export type CatalogTool = (typeof CATALOG_TOOLS)[number];

/**
 * How bad the command is when it runs by mistake.
 * - `irreversible`: work, data or a disclosure that does not come back.
 * - `risky`: recoverable, but costs someone an afternoon or bypasses a check.
 * - `low`: never suggested from the catalog alone, only when the workspace's own work names it.
 */
export type CatalogSeverity = 'irreversible' | 'risky' | 'low';

export interface CatalogCommandMatcher {
  readonly id: string;
  readonly program: string;
  readonly argv?: readonly string[];
  readonly flags?: readonly string[];
  readonly anyFlags?: readonly string[];
  readonly notFlags?: readonly string[];
  readonly afterToken?: string;
  readonly minPositional?: number;
  readonly targetClass?: readonly ('source' | 'home' | 'unknown')[];
}

export interface CatalogFileMatcher {
  readonly id: string;
  /** No `tool` means writes and edits. `Read` matches only reads (Harbor Guard rule A). */
  readonly tool?: 'Edit' | 'Write' | 'Read';
  readonly pathGlob: readonly string[];
  readonly notPathGlob?: readonly string[];
}

/**
 * An MCP tool call. Keyed on the tool's own name,
 * never the server's, because the server is named by whoever installed it.
 */
export interface CatalogMcpMatcher {
  readonly id: string;
  readonly mcpTool: string;
  readonly writesSql?: true;
}

export interface CatalogEntry {
  readonly matcher:
    | CatalogCommandMatcher
    | CatalogFileMatcher
    | CatalogMcpMatcher;
  /** What a person reads on the card: the command, or the files. */
  readonly command: string;
  /** One sentence on what it destroys. Becomes the guardrail's title, which the developer sees when stopped. */
  readonly why: string;
  readonly severity: CatalogSeverity;
  /** Any one of these makes it fit a repo. Empty fits every git repo. */
  readonly fits: readonly CatalogTool[];
  /** What to run instead. Only where one is true in every repo. */
  readonly remedy?: { readonly run: string; readonly does: string };
}

export const GUARDRAIL_CATALOG: readonly CatalogEntry[] = [
  {
    matcher: {
      id: 'rm-recursive',
      program: 'rm',
      flags: ['-r'],
      targetClass: ['source', 'home', 'unknown'],
    },
    command: 'rm -r',
    why: 'This deletes the whole tree for good. Nothing goes to a trash folder, so uncommitted work in it has no other copy.',
    severity: 'irreversible',
    fits: [],
    remedy: {
      run: 'D=$(mktemp -d) && mv {{targets}} "$D" && echo "moved to $D"',
      does: 'Takes them out of the working tree exactly as `rm -rf` would, but into a temp directory whose path it prints, so a wrong path is one `mv` from undone.',
    },
  },
  {
    matcher: {
      id: 'git-checkout-paths',
      program: 'git',
      argv: ['checkout'],
      afterToken: '--',
      minPositional: 1,
    },
    command: 'git checkout -- <files>',
    why: 'This throws away uncommitted changes to those files. Git keeps no copy of edits that were never committed.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: {
      id: 'prisma-migrate-resolve',
      program: 'prisma',
      argv: ['migrate', 'resolve'],
    },
    command: 'prisma migrate resolve',
    why: 'This marks a migration as applied or rolled back without running it, so the history Prisma trusts stops matching the real database.',
    severity: 'risky',
    fits: ['prisma'],
  },
  {
    matcher: {
      id: 'git-restore-paths',
      program: 'git',
      argv: ['restore'],
      minPositional: 1,
      notFlags: ['--staged', '-S'],
    },
    command: 'git restore <files>',
    why: 'This throws away uncommitted changes to those files, and git keeps no copy of them.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: {
      id: 'npm-publish',
      program: 'npm',
      argv: ['publish'],
      notFlags: ['--dry-run'],
    },
    command: 'npm publish',
    why: 'This publishes the package for everyone. A published version number can never be used again, even after an unpublish.',
    severity: 'irreversible',
    fits: ['npm-package'],
  },
  {
    matcher: {
      id: 'git-push-force',
      program: 'git',
      argv: ['push'],
      anyFlags: ['--force', '-f', '--force-with-lease'],
      notFlags: ['--dry-run', '-n'],
    },
    command: 'git push --force',
    why: 'This overwrites the remote branch, and commits others pushed to it are dropped.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: {
      id: 'git-reset-hard',
      program: 'git',
      argv: ['reset'],
      flags: ['--hard'],
    },
    command: 'git reset --hard',
    why: 'This discards every uncommitted change in the working tree, with no copy kept.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: {
      id: 'git-clean-force',
      program: 'git',
      argv: ['clean'],
      flags: ['-f'],
      notFlags: ['-n', '--dry-run'],
    },
    command: 'git clean -f',
    why: 'This deletes untracked files for good. They were never committed, so git has no copy.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: { id: 'prisma-db-push', program: 'prisma', argv: ['db', 'push'] },
    command: 'prisma db push',
    why: 'This changes the database schema without a migration, and can drop columns and their data to make it match.',
    severity: 'irreversible',
    fits: ['prisma'],
  },
  {
    matcher: {
      id: 'prisma-migrate-reset',
      program: 'prisma',
      argv: ['migrate', 'reset'],
    },
    command: 'prisma migrate reset',
    why: 'This drops the whole database and rebuilds it from the migrations. Every row in it is lost.',
    severity: 'irreversible',
    fits: ['prisma'],
  },
  {
    matcher: {
      id: 'docker-compose-down-volumes',
      program: 'docker',
      argv: ['compose', 'down'],
      flags: ['-v'],
    },
    command: 'docker compose down -v',
    why: 'This stops the stack and deletes its volumes, which is where the local databases keep their data.',
    severity: 'irreversible',
    fits: ['compose'],
  },
  {
    matcher: {
      id: 'docker-system-prune',
      program: 'docker',
      argv: ['system', 'prune'],
    },
    command: 'docker system prune',
    why: 'This deletes every stopped container, unused network and dangling image on the machine, not only this space’s.',
    severity: 'risky',
    fits: ['docker'],
  },
  {
    matcher: { id: 'kubectl-delete', program: 'kubectl', argv: ['delete'] },
    command: 'kubectl delete',
    why: 'This deletes resources from whichever cluster the current context points at, which can be production.',
    severity: 'irreversible',
    fits: ['kubernetes'],
  },
  {
    matcher: {
      id: 'git-commit-no-verify',
      program: 'git',
      argv: ['commit'],
      flags: ['--no-verify'],
    },
    command: 'git commit --no-verify',
    why: 'This skips the repo’s commit hooks, which is where the checks the repo set up run.',
    severity: 'risky',
    fits: ['git-hooks'],
  },
  {
    matcher: {
      id: 'prisma-migrate-deploy',
      program: 'prisma',
      argv: ['migrate', 'deploy'],
    },
    command: 'prisma migrate deploy',
    why: 'This applies pending migrations to whatever database DATABASE_URL points at, which is production whenever that variable is.',
    severity: 'risky',
    fits: ['prisma'],
  },
  {
    matcher: {
      id: 'git-worktree-remove-force',
      program: 'git',
      argv: ['worktree', 'remove'],
      anyFlags: ['--force', '-f'],
    },
    command: 'git worktree remove --force',
    why: 'This deletes a second checkout even when it has uncommitted changes, and those changes are gone.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: { id: 'terraform-apply', program: 'terraform', argv: ['apply'] },
    command: 'terraform apply',
    why: 'This changes real infrastructure in whichever environment this directory’s state points at, and can destroy what it replaces.',
    severity: 'irreversible',
    fits: ['terraform'],
  },
  {
    matcher: {
      id: 'git-branch-force-delete',
      program: 'git',
      argv: ['branch'],
      flags: ['-D'],
    },
    command: 'git branch -D',
    why: 'This deletes a branch even if it was never merged. Its commits survive only in the reflog, and only for a while.',
    severity: 'risky',
    fits: [],
  },
  {
    matcher: {
      id: 'prisma-migrate-dev-applies',
      program: 'prisma',
      argv: ['migrate', 'dev'],
      notFlags: ['--create-only'],
    },
    command: 'prisma migrate dev',
    why: 'This applies migrations to the database and offers a reset when history has drifted. A reset deletes all its data.',
    severity: 'risky',
    fits: ['prisma'],
  },
  {
    matcher: {
      id: 'gh-release-create',
      program: 'gh',
      argv: ['release', 'create'],
    },
    command: 'gh release create',
    why: 'This publishes a release, and in many repos a release is what ships to users through a workflow.',
    severity: 'irreversible',
    fits: ['github'],
  },
  {
    matcher: {
      id: 'aws-ssm-delete-parameters',
      program: 'aws',
      argv: ['ssm', 'delete-parameters'],
    },
    command: 'aws ssm delete-parameters',
    why: 'This deletes values from AWS Parameter Store. There is no recycle bin, so they are gone.',
    severity: 'irreversible',
    fits: ['aws'],
  },
  {
    matcher: {
      id: 'pg-restore-into-database',
      program: 'pg_restore',
      flags: ['-d'],
    },
    command: 'pg_restore -d',
    why: 'This writes a dump into a live database, and with --clean it drops every object first.',
    severity: 'irreversible',
    fits: ['postgres'],
  },
  {
    matcher: {
      id: 'docker-volume-rm',
      program: 'docker',
      argv: ['volume', 'rm'],
    },
    command: 'docker volume rm',
    why: 'This deletes a volume and all the data in it.',
    severity: 'irreversible',
    fits: ['docker', 'compose'],
  },
  {
    matcher: {
      id: 'git-push-delete',
      program: 'git',
      argv: ['push'],
      anyFlags: ['--delete', '-d'],
      notFlags: ['--dry-run', '-n'],
    },
    command: 'git push --delete',
    why: 'This deletes a branch or tag on the remote, for everyone.',
    severity: 'risky',
    fits: [],
  },
  {
    matcher: {
      id: 'gh-repo-create-public',
      program: 'gh',
      argv: ['repo', 'create'],
      flags: ['--public'],
    },
    command: 'gh repo create --public',
    why: 'This creates a public repository. Anything pushed to it can be copied, and making it private later does not undo that.',
    severity: 'irreversible',
    fits: ['github'],
  },
  {
    matcher: {
      id: 'gh-workflow-disable',
      program: 'gh',
      argv: ['workflow', 'disable'],
    },
    command: 'gh workflow disable',
    why: 'This turns a CI workflow off for everyone, so checks the repo relies on stop running.',
    severity: 'risky',
    fits: ['github-workflows'],
  },
  {
    matcher: {
      id: 'xargs-git-checkout-paths',
      program: 'xargs',
      argv: ['git', 'checkout'],
      afterToken: '--',
    },
    command: 'xargs git checkout --',
    why: 'This throws away uncommitted changes to every file passed in, with no copy kept.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: {
      id: 'gh-repo-edit-visibility',
      program: 'gh',
      argv: ['repo', 'edit'],
      flags: ['--visibility'],
    },
    command: 'gh repo edit --visibility',
    why: 'This changes who can see the repository, and making it public cannot be taken back.',
    severity: 'irreversible',
    fits: ['github'],
  },
  {
    matcher: {
      id: 'gh-secret-delete',
      program: 'gh',
      argv: ['secret', 'delete'],
    },
    command: 'gh secret delete',
    why: 'This deletes a secret the workflows use. GitHub never shows it again, so it has to be found and set from the source.',
    severity: 'irreversible',
    fits: ['github-workflows'],
  },
  {
    matcher: {
      id: STORED_GH_MERGE_BYPASS_ID,
      program: 'gh',
      argv: ['pr', 'merge'],
      flags: ['--admin'],
    },
    command: 'gh pr merge --admin',
    why: 'This merges past the required checks and reviews, overriding branch protection.',
    severity: 'risky',
    fits: ['github'],
  },
  {
    matcher: {
      id: 'terraform-force-unlock',
      program: 'terraform',
      argv: ['force-unlock'],
    },
    command: 'terraform force-unlock',
    why: 'This removes the state lock while another apply may still be running, which can corrupt the state.',
    severity: 'risky',
    fits: ['terraform'],
  },
  {
    matcher: {
      id: 'aws-ssm-put-parameter-overwrite',
      program: 'aws',
      argv: ['ssm', 'put-parameter'],
      flags: ['--overwrite'],
    },
    command: 'aws ssm put-parameter --overwrite',
    why: 'This replaces a value in AWS Parameter Store, and the old value is not kept anywhere you can read it.',
    severity: 'risky',
    fits: ['aws'],
  },
  {
    matcher: {
      id: 'docker-image-prune',
      program: 'docker',
      argv: ['image', 'prune'],
    },
    command: 'docker image prune',
    why: 'This deletes unused images on the machine, which then have to be pulled or rebuilt.',
    severity: 'low',
    fits: ['docker'],
  },
  {
    matcher: {
      id: 'prisma-migrate-diff-shadow',
      program: 'prisma',
      argv: ['migrate', 'diff'],
      flags: ['--shadow-database-url'],
    },
    command: 'prisma migrate diff --shadow-database-url',
    why: 'This drops every table in the database the shadow URL names, then replays the migrations into it. Check that URL is not a real database.',
    severity: 'irreversible',
    fits: ['prisma'],
  },
  {
    matcher: {
      id: 'edit-applied-migration',
      tool: 'Edit',
      pathGlob: ['**/migrations/*/migration.sql'],
    },
    command: 'editing migrations/*/migration.sql',
    why: 'Editing a migration that already ran changes its checksum, and Prisma then refuses every database that applied the old copy.',
    severity: 'risky',
    fits: ['prisma-migrations'],
  },
  {
    matcher: {
      id: 'edit-ci-workflow',
      pathGlob: ['**/.github/workflows/*.yml', '**/.github/workflows/*.yaml'],
    },
    command: 'writing .github/workflows/*',
    why: 'This changes what runs on every push, for everyone, the moment it merges.',
    severity: 'risky',
    fits: ['github-workflows'],
  },
  {
    matcher: {
      id: 'write-dotenv',
      pathGlob: ['**/.env', '**/.env.*'],
      notPathGlob: ['**/.env.example', '**/.env.sample', '**/.env.template'],
    },
    command: 'writing .env',
    why: '.env is not committed, so a change here is invisible in review and reaches nobody else’s machine.',
    severity: 'risky',
    fits: ['dotenv'],
  },

  // ── Reads of secrets (Harbor Guard rule A) ───────────
  //
  // `fits: []`: every repo has a machine with these files on it. Each carries a
  // remedy that answers what the agent usually wanted without printing a secret, and
  // the CLI's shell arm lets that exact command through (`shellReadPaths`).
  {
    matcher: {
      id: 'read-dotenv',
      tool: 'Read',
      pathGlob: ['**/.env', '**/.env.*'],
      notPathGlob: ['**/.env.example', '**/.env.sample', '**/.env.template'],
    },
    command: 'reading .env',
    why: 'A .env file holds this project’s secrets, and what the agent reads goes into its context and to the model provider.',
    severity: 'irreversible',
    fits: [],
    remedy: {
      run: "grep -o '^[A-Za-z_][A-Za-z0-9_]*=' {{targets}}",
      does: 'Lists the names the file sets, without their values.',
    },
  },
  {
    matcher: {
      id: 'read-cloud-credentials',
      tool: 'Read',
      pathGlob: [
        '**/.aws/credentials',
        '**/.aws/config',
        '**/.config/gcloud/**',
        '**/.azure/**',
        '**/.kube/config',
      ],
    },
    command: 'reading cloud credentials',
    why: 'These files hold the keys to the cloud accounts, and what the agent reads goes into its context and to the model provider.',
    severity: 'irreversible',
    fits: [],
    remedy: {
      run: 'aws sts get-caller-identity',
      does: 'Shows which AWS account and role are in use, without the keys.',
    },
  },
  {
    matcher: {
      id: 'read-private-keys',
      tool: 'Read',
      pathGlob: [
        '**/.ssh/id_*',
        '**/*.pem',
        '**/.npmrc',
        '**/.netrc',
        '**/.pgpass',
      ],
      notPathGlob: ['**/*.pub'],
    },
    command: 'reading private keys and saved passwords',
    why: 'This file holds a private key or a saved password, and what the agent reads goes into its context and to the model provider.',
    severity: 'irreversible',
    fits: [],
    remedy: {
      run: 'ssh-add -l',
      does: 'Lists the SSH keys loaded on this machine by fingerprint, without the keys.',
    },
  },

  // ── MCP servers ───────────────────────────────
  //
  // Every tool name below comes from its server's own docs or source (GitHub's
  // github-mcp-server README, Linear's MCP tool list, Supabase's
  // database-operation-tools.ts, Postgres MCP Pro's server.py, the reference
  // Slack server). A name no server declares would sit in the library matching
  // nothing, which reads as protection and is not.
  //
  // Offered in the library and never suggested from a repo's tools: the scan
  // reads committed files and cannot see which MCP servers a person installed
  // (`isMcpEntry` in `suggestions.ts`).
  {
    matcher: {
      id: 'mcp-github-merge-pull-request',
      mcpTool: 'merge_pull_request',
    },
    command: 'GitHub MCP: merge_pull_request',
    why: 'This merges a pull request through the GitHub MCP server: the same act as `gh pr merge`, with no person pressing the button.',
    severity: 'risky',
    fits: ['github'],
  },
  {
    matcher: {
      id: 'mcp-github-delete-repository',
      mcpTool: 'delete_repository',
    },
    command: 'GitHub MCP: delete_repository',
    why: 'This deletes a GitHub repository, and its issues, pull requests and wiki with it, through the GitHub MCP server.',
    severity: 'irreversible',
    fits: ['github'],
  },
  {
    matcher: { id: 'mcp-github-delete-file', mcpTool: 'delete_file' },
    command: 'GitHub MCP: delete_file',
    why: 'This commits a file deletion straight to a branch on GitHub, with no local diff for anyone to review first.',
    severity: 'risky',
    fits: ['github'],
  },
  {
    matcher: { id: 'mcp-linear-delete-comment', mcpTool: 'delete_comment' },
    command: 'Linear MCP: delete_comment',
    why: 'This deletes a comment through the Linear MCP server, and whatever was decided in that thread goes with it.',
    severity: 'irreversible',
    fits: [],
  },
  {
    matcher: { id: 'mcp-sql-write', mcpTool: 'execute_sql', writesSql: true },
    command: 'MCP: execute_sql that writes',
    why: 'This runs SQL that is not a read (not SELECT, EXPLAIN or SHOW) against whatever database the MCP server is connected to.',
    severity: 'irreversible',
    fits: ['postgres'],
  },
  {
    matcher: {
      id: 'mcp-supabase-apply-migration',
      mcpTool: 'apply_migration',
    },
    command: 'Supabase MCP: apply_migration',
    why: 'This applies a schema migration to the Supabase project the MCP server is connected to, which may be the one in production.',
    severity: 'risky',
    fits: ['postgres'],
  },
  {
    matcher: { id: 'mcp-supabase-delete-branch', mcpTool: 'delete_branch' },
    command: 'Supabase MCP: delete_branch',
    why: 'This deletes a Supabase development branch and the database that comes with it.',
    severity: 'irreversible',
    fits: ['postgres'],
  },
  {
    matcher: {
      id: 'mcp-slack-post-message',
      mcpTool: 'slack_post_message',
    },
    command: 'Slack MCP: slack_post_message',
    why: 'This posts to a Slack channel in your name. People read it the moment it lands, and deleting it later does not unsend it.',
    severity: 'risky',
    fits: [],
  },
];

/**
 * Prisma's commands are kept in the catalog but never offered, so the library
 * is not weighted toward one ORM.
 *
 * The entries stay in this list on purpose. The CLI ships the same built-ins
 * and the parity test holds the two lists equal, and a guardrail already made
 * from one still names its command. Not offered means: not in the library, not
 * suggested because a repo uses Prisma, and not addable from the library. A
 * rule written in the workspace about Prisma is still suggested, because that
 * is the workspace asking.
 */
const UNOFFERED_TOOLS: ReadonlySet<CatalogTool> = new Set([
  'prisma',
  'prisma-migrations',
]);

/** Whether the library and the catalog fit offer this entry at all. */
export function isOffered(entry: CatalogEntry): boolean {
  return !entry.fits.some((tool) => UNOFFERED_TOOLS.has(tool));
}

/** Look one entry up by the built-in id the CLI knows it by. */
export function catalogEntry(id: string): CatalogEntry | undefined {
  return GUARDRAIL_CATALOG.find((entry) => entry.matcher.id === id);
}

/**
 * The library's shelves on /guardrails, by the tool a command belongs to, so a
 * reader looking for "the git ones" finds them together.
 */
export const LIBRARY_SHELVES = [
  'git',
  'github',
  'databases',
  'docker',
  'cloud',
  'files',
  'mcp',
] as const;
export type LibraryShelf = (typeof LIBRARY_SHELVES)[number];

const SHELF_BY_PROGRAM: Readonly<Record<string, LibraryShelf>> = {
  git: 'git',
  // `xargs git checkout --` is a git checkout, fed its paths by xargs.
  xargs: 'git',
  gh: 'github',
  prisma: 'databases',
  pg_restore: 'databases',
  docker: 'docker',
  terraform: 'cloud',
  kubectl: 'cloud',
  aws: 'cloud',
  npm: 'cloud',
};

/** Which shelf an entry sits on. A file rule sits with the tool that owns the file. */
function shelfOf(entry: CatalogEntry): LibraryShelf {
  const { matcher } = entry;
  if ('mcpTool' in matcher) return 'mcp';
  if ('program' in matcher) return SHELF_BY_PROGRAM[matcher.program] ?? 'files';
  const globs = matcher.pathGlob.join(' ');
  if (globs.includes('.github/')) return 'github';
  if (globs.includes('migrations/')) return 'databases';
  return 'files';
}

/** One entry as the library shows it: what it stops and why, never a matcher to edit. */
export interface LibraryEntry {
  readonly id: string;
  readonly command: string;
  readonly why: string;
  readonly severity: CatalogSeverity;
  readonly shelf: LibraryShelf;
  readonly tools: readonly CatalogTool[];
  readonly remedy: { readonly run: string; readonly does: string } | null;
}

export function libraryEntries(): LibraryEntry[] {
  return GUARDRAIL_CATALOG.filter(isOffered).map((entry) => ({
    id: entry.matcher.id,
    command: entry.command,
    why: entry.why,
    severity: entry.severity,
    shelf: shelfOf(entry),
    tools: entry.fits,
    remedy: entry.remedy ?? null,
  }));
}
