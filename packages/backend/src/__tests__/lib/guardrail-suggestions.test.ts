/**
 * Which guardrails a workspace is offered, from what it already wrote and built.
 */
import {
  buildSuggestions,
  mightNameACommand,
  shapeKey,
  suggestedMatcherId,
  type RepoGuardrailFacts,
  type SuggestionInputs,
} from '@/lib/guardrails/suggestions';
import { repoFactsSchema } from '@/lib/validations/guardrail.validation';
import { STORED_GH_MERGE_BYPASS_ID } from '@/lib/kg/stored-values';

const GITLAB = 'https://gitlab.com/acme/api';
const GITHUB = 'https://github.com/acme/web';

const noFacts: RepoGuardrailFacts = { tools: [], scripts: [], denies: [] };

function inputs(overrides: Partial<SuggestionInputs> = {}): SuggestionInputs {
  return {
    repos: [],
    drafts: [],
    existing: [],
    dismissed: new Set(),
    ...overrides,
  };
}

const keys = (input: SuggestionInputs): string[] =>
  buildSuggestions(input).map((s) => s.key);

describe('buildSuggestions', () => {
  it('offers nothing to a workspace with no repos and no rules', () => {
    expect(buildSuggestions(inputs())).toEqual([]);
  });

  it('offers the catalog entries that fit any git repo, and only those, for a bare repo', () => {
    const offered = keys(
      inputs({ repos: [{ originUrl: GITLAB, facts: null }] })
    );
    expect(offered).toContain('rm-recursive');
    expect(offered).toContain('git-reset-hard');
    expect(offered).not.toContain('prisma-db-push');
    expect(offered).not.toContain(STORED_GH_MERGE_BYPASS_ID);
  });

  it('reads github off the origin, with no scan', () => {
    const offered = keys(
      inputs({ repos: [{ originUrl: GITHUB, facts: null }] })
    );
    expect(offered).toContain(STORED_GH_MERGE_BYPASS_ID);
  });

  /**
   * A repo on GitHub says nothing about whether its people installed the
   * GitHub MCP server, so an MCP entry stays in the library and out of here.
   */
  it('never offers an MCP entry for a repo’s tools', () => {
    const offered = keys(
      inputs({
        repos: [
          { originUrl: GITHUB, facts: { ...noFacts, tools: ['postgres'] } },
        ],
      })
    );
    expect(offered.filter((key) => key.startsWith('mcp-'))).toEqual([]);
  });

  it('offers a tool’s entries only where a repo uses the tool', () => {
    const offered = keys(
      inputs({
        repos: [
          { originUrl: GITLAB, facts: { ...noFacts, tools: ['terraform'] } },
        ],
      })
    );
    expect(offered).toContain('terraform-apply');
    expect(offered).not.toContain('kubectl-delete');
  });

  it('never offers a Prisma built-in for using Prisma', () => {
    const offered = keys(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: { ...noFacts, tools: ['prisma', 'prisma-migrations'] },
          },
        ],
      })
    );
    expect(offered.filter((key) => key.startsWith('prisma'))).toEqual([]);
    expect(offered).not.toContain('edit-applied-migration');
  });

  it('merges a rule that drafts to a built-in into that built-in, titled by the rule', () => {
    const [first] = buildSuggestions(
      inputs({
        repos: [
          { originUrl: GITLAB, facts: { ...noFacts, tools: ['terraform'] } },
        ],
        drafts: [
          {
            conventionId: 'conv1',
            body: 'Never run terraform apply from a laptop.',
            spaceId: null,
            matcher: { program: 'terraform', argv: ['apply'] },
            title: 'Never run terraform apply from a laptop.',
          },
        ],
      })
    );
    expect(first.key).toBe('terraform-apply');
    expect(first.fromWorkspace).toBe(true);
    expect(first.title).toBe('Never run terraform apply from a laptop.');
    expect(first.sources.map((s) => s.kind)).toEqual(['rule', 'catalog']);
  });

  it('still offers a Prisma command the workspace’s own rule asks for', () => {
    const [first] = buildSuggestions(
      inputs({
        repos: [
          { originUrl: GITLAB, facts: { ...noFacts, tools: ['prisma'] } },
        ],
        drafts: [
          {
            conventionId: 'conv1',
            body: 'Never run prisma db push; it skips migrations.',
            spaceId: null,
            matcher: { program: 'prisma', argv: ['db', 'push'] },
            title: 'Never run prisma db push; it skips migrations.',
          },
        ],
      })
    );
    expect(first.key).toBe('prisma-db-push');
    expect(first.sources.map((s) => s.kind)).toEqual(['rule']);
  });

  it('offers a rule that is not a built-in under its own key, with an id a refusal can name', () => {
    const [only] = buildSuggestions(
      inputs({
        drafts: [
          {
            conventionId: 'conv2',
            body: 'Do not run `vercel --prod` from a laptop.',
            spaceId: 'space1',
            matcher: { program: 'vercel', flags: ['--prod'] },
            title: 'Do not run `vercel --prod` from a laptop.',
          },
        ],
      })
    );
    expect(only.key).toBe('rule:conv2');
    expect(only.catalogId).toBeNull();
    expect(only.severity).toBe('risky');
    expect(only.matcher).toMatchObject({
      program: 'vercel',
      flags: ['--prod'],
    });
    expect((only.matcher as { id: string }).id).toMatch(
      /^vercel-prod-[0-9a-f]{6}$/
    );
    expect(only.sources[0]).toMatchObject({
      kind: 'rule',
      spaceId: 'space1',
    });
  });

  it('turns a deny entry naming a built-in into that built-in', () => {
    const [first] = buildSuggestions(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: {
              ...noFacts,
              denies: [
                {
                  agent: 'claude',
                  entry: 'Bash(git push --force:*)',
                  command: 'git push --force',
                  catalogId: 'git-push-force',
                },
              ],
            },
          },
        ],
      })
    );
    expect(first.key).toBe('git-push-force');
    expect(first.sources[0]).toMatchObject({
      kind: 'deny',
      originUrl: GITLAB,
      entry: 'Bash(git push --force:*)',
    });
  });

  it('offers a deny entry that is not a built-in with a title that says where it came from', () => {
    const suggestion = buildSuggestions(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: {
              ...noFacts,
              denies: [
                {
                  agent: 'claude',
                  entry: 'Bash(supabase db reset:*)',
                  command: 'supabase db reset',
                  matcher: { program: 'supabase', argv: ['db', 'reset'] },
                },
              ],
            },
          },
        ],
      })
    ).find((s) => s.key === 'deny:supabase db reset');
    expect(suggestion?.title).toBe(
      "This repo's Claude settings deny `supabase db reset`."
    );
    expect(suggestion?.fromWorkspace).toBe(true);
  });

  // Live sim: a denied script is matched by what it runs (0.6.10), and
  // the title named only that, so an agent that typed `yarn seed` was told the
  // settings deny `node scripts/seed.js --wipe`, which they never say.
  it('names the denied script call in the title, and what it runs', () => {
    const suggestion = buildSuggestions(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: {
              ...noFacts,
              denies: [
                {
                  agent: 'claude',
                  entry: 'Bash(npm run seed:*)',
                  command: 'npm run seed',
                  matcher: {
                    program: 'node',
                    argv: ['scripts/seed.js'],
                    flags: ['--wipe'],
                  },
                },
              ],
            },
          },
        ],
      })
    ).find((s) => s.key === 'deny:node scripts/seed.js --wipe');
    expect(suggestion?.title).toBe(
      "This repo's Claude settings deny `npm run seed`, which runs `node scripts/seed.js --wipe`."
    );
  });

  it('merges a deny matcher that has the shape of a built-in into the built-in', () => {
    const offered = keys(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: {
              ...noFacts,
              denies: [
                {
                  agent: 'claude',
                  entry: 'Bash(git reset --hard:*)',
                  command: 'git reset --hard',
                  matcher: {
                    program: 'git',
                    argv: ['reset'],
                    flags: ['--hard'],
                  },
                },
              ],
            },
          },
        ],
      })
    );
    expect(offered[0]).toBe('git-reset-hard');
    expect(offered.filter((k) => k.startsWith('deny:'))).toEqual([]);
  });

  it('names one suggestion once, whichever sources ask for it, own work first', () => {
    const suggestions = buildSuggestions(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: {
              tools: ['prisma'],
              scripts: [
                {
                  file: 'package.json',
                  name: 'db:sync',
                  command: 'prisma db push',
                  catalogId: 'prisma-db-push',
                },
              ],
              denies: [
                {
                  agent: 'claude',
                  entry: 'Bash(npx prisma db push:*)',
                  command: 'npx prisma db push',
                  catalogId: 'prisma-db-push',
                },
              ],
            },
          },
        ],
        drafts: [
          {
            conventionId: 'conv1',
            body: 'Never prisma db push.',
            spaceId: null,
            matcher: { program: 'prisma', argv: ['db', 'push'] },
            title: 'Never prisma db push.',
          },
        ],
      })
    );
    const push = suggestions.filter((s) => s.key === 'prisma-db-push');
    expect(push).toHaveLength(1);
    // No `catalog` source: a Prisma built-in is never offered for fitting.
    expect(push[0].sources.map((s) => s.kind)).toEqual([
      'rule',
      'deny',
      'script',
    ]);
    expect(suggestions[0].key).toBe('prisma-db-push');
  });

  it('ranks what the workspace asked for above what only fits', () => {
    const offered = keys(
      inputs({
        repos: [
          {
            originUrl: GITLAB,
            facts: {
              ...noFacts,
              tools: ['terraform'],
              denies: [
                {
                  agent: 'claude',
                  entry: 'Bash(terraform apply:*)',
                  command: 'terraform apply',
                  catalogId: 'terraform-apply',
                },
              ],
            },
          },
        ],
      })
    );
    expect(offered[0]).toBe('terraform-apply');
    expect(offered.indexOf('rm-recursive')).toBeGreaterThan(0);
  });

  it('leaves out a low-risk built-in unless the workspace’s own work asks for it', () => {
    const docker = { ...noFacts, tools: ['docker' as const] };
    expect(
      keys(inputs({ repos: [{ originUrl: GITLAB, facts: docker }] }))
    ).not.toContain('docker-image-prune');
    expect(
      keys(
        inputs({
          repos: [
            {
              originUrl: GITLAB,
              facts: {
                ...docker,
                scripts: [
                  {
                    file: 'package.json',
                    name: 'clean',
                    command: 'docker image prune -a',
                    catalogId: 'docker-image-prune',
                  },
                ],
              },
            },
          ],
        })
      )
    ).toContain('docker-image-prune');
  });

  describe('what is not offered again', () => {
    const repos = [{ originUrl: GITLAB, facts: null }];

    it('a command an existing guardrail already covers, whatever its id', () => {
      expect(
        keys(
          inputs({
            repos,
            existing: [
              {
                matcher: {
                  id: 'mine',
                  program: 'git',
                  argv: ['reset'],
                  flags: ['--hard'],
                },
                conventionId: null,
              },
            ],
          })
        )
      ).not.toContain('git-reset-hard');
    });

    it('a built-in an existing guardrail is named after, whatever its shape now', () => {
      expect(
        keys(
          inputs({
            repos,
            existing: [
              {
                matcher: { id: 'rm-recursive', program: 'rm', flags: ['-rf'] },
                conventionId: null,
              },
            ],
          })
        )
      ).not.toContain('rm-recursive');
    });

    it('a rule a guardrail already cites', () => {
      expect(
        keys(
          inputs({
            drafts: [
              {
                conventionId: 'conv2',
                body: 'No `vercel --prod`.',
                spaceId: null,
                matcher: { program: 'vercel', flags: ['--prod'] },
                title: 'No `vercel --prod`.',
              },
            ],
            existing: [
              { matcher: { id: 'other', program: 'x' }, conventionId: 'conv2' },
            ],
          })
        )
      ).toEqual([]);
    });

    it('anything turned down', () => {
      expect(
        keys(inputs({ repos, dismissed: new Set(['rm-recursive']) }))
      ).not.toContain('rm-recursive');
    });
  });
});

describe('shapeKey', () => {
  it('keys an MCP rule on its tool, whichever server it names', () => {
    expect(
      shapeKey({ id: 'a', mcpTool: 'merge_pull_request', mcpServer: 'gh' })
    ).toBe(shapeKey({ id: 'b', mcpTool: 'merge_pull_request' }));
    expect(
      shapeKey({ id: 'c', mcpTool: 'execute_sql', writesSql: true })
    ).not.toBe(shapeKey({ id: 'd', mcpTool: 'execute_sql' }));
  });

  it('ignores the narrowing fields and the order of flags', () => {
    expect(
      shapeKey({ program: 'rm', flags: ['-r', '-f'], targetClass: ['source'] })
    ).toBe(shapeKey({ program: 'rm', flags: ['-f', '-r'], minPositional: 1 }));
  });

  it('keeps argv order, since `db push` is not `push db`', () => {
    expect(shapeKey({ program: 'prisma', argv: ['db', 'push'] })).not.toBe(
      shapeKey({ program: 'prisma', argv: ['push', 'db'] })
    );
  });

  it('is null for anything that is not a matcher', () => {
    expect(shapeKey(null)).toBeNull();
    expect(shapeKey({ id: 'x' })).toBeNull();
  });
});

describe('suggestedMatcherId', () => {
  it('is readable and stable', () => {
    const shape = { program: 'supabase', argv: ['db', 'reset'] };
    expect(suggestedMatcherId(shape)).toMatch(
      /^supabase-db-reset-[0-9a-f]{6}$/
    );
    expect(suggestedMatcherId(shape)).toBe(suggestedMatcherId({ ...shape }));
  });

  it('differs for two commands that slug the same', () => {
    expect(suggestedMatcherId({ program: 'a', argv: ['b-c'] })).not.toBe(
      suggestedMatcherId({ program: 'a', argv: ['b', 'c'] })
    );
  });
});

describe('mightNameACommand', () => {
  it.each([
    'Never run `pnpm deploy` from a laptop.',
    'Do not git push --force to main.',
    'Use psql only against the replica.',
  ])('asks the drafter about %p', (body) => {
    expect(mightNameACommand(body)).toBe(true);
  });

  it.each([
    'Make sure every page has a loading state.',
    'Go through the checklist before a release.',
    'Prefer named exports over default exports.',
    'Keep the gitignore and the npmrc tidy.',
  ])('spends no call on %p', (body) => {
    expect(mightNameACommand(body)).toBe(false);
  });
});

describe('repoFactsSchema, the one door a machine writes repo facts through', () => {
  const valid = {
    originUrl: 'https://gitlab.com/acme/api',
    facts: {
      tools: ['prisma'],
      scripts: [
        {
          file: 'packages/db/package.json',
          name: 'db:sync',
          command: 'prisma db push',
          catalogId: 'prisma-db-push',
        },
      ],
      denies: [
        {
          agent: 'claude',
          entry: 'Bash(supabase db reset:*)',
          command: 'supabase db reset',
          matcher: { program: 'supabase', argv: ['db', 'reset'] },
        },
      ],
    },
  };

  it('accepts what the scan sends', () => {
    expect(repoFactsSchema.safeParse(valid).success).toBe(true);
  });

  it.each([
    ['an absolute path', { file: '/etc/passwd' }],
    ['a path out of the repo', { file: '../other/package.json' }],
    ['a built-in Harbor does not ship', { catalogId: 'rm-everything' }],
  ])('refuses a script with %s', (_label, change) => {
    const body = {
      ...valid,
      facts: {
        ...valid.facts,
        scripts: [{ ...valid.facts.scripts[0], ...change }],
      },
    };
    expect(repoFactsSchema.safeParse(body).success).toBe(false);
  });

  it('refuses a deny entry that names neither a built-in nor a matcher', () => {
    const { matcher: _matcher, ...bare } = valid.facts.denies[0];
    const body = { ...valid, facts: { ...valid.facts, denies: [bare] } };
    expect(repoFactsSchema.safeParse(body).success).toBe(false);
  });

  it('refuses a field the scan does not send, such as file contents', () => {
    const body = { ...valid, facts: { ...valid.facts, env: 'SECRET=1' } };
    expect(repoFactsSchema.safeParse(body).success).toBe(false);
  });

  it('refuses a tool it has no entries for', () => {
    const body = { ...valid, facts: { ...valid.facts, tools: ['cobol'] } };
    expect(repoFactsSchema.safeParse(body).success).toBe(false);
  });
});
