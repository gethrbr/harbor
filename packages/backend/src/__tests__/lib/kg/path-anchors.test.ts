import {
  PATH_ANCHOR_VERSION,
  anchorMatches,
  anchoredAtoms,
  atomNeedsPathAnchors,
  derivePathAnchors,
  factsNamingFile,
  fileNames,
  fileOwnName,
  keptAnchors,
} from '@/lib/kg/path-anchors';

/**
 * The fastest of 3 runs in ms: a pause on a busy CI runner is not the code's
 * cost. A single run against a tight budget failed CI on unrelated PRs.
 */
function bestOfThree(run: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe("path anchors · derivation from a rule's text", () => {
  it('names a repo-relative path with its directory', () => {
    expect(
      derivePathAnchors(
        'In packages/backend/scripts/mutation-sweep.mjs, an entry that mutates must name its table.'
      )
    ).toEqual(['packages/backend/scripts/mutation-sweep.mjs']);
  });

  it('turns a bare code basename into a depth-free glob', () => {
    expect(
      derivePathAnchors(
        'In the Harbor web app, a feature that is part of the pitch gets its own row in nav-main.tsx.'
      )
    ).toEqual(['**/nav-main.tsx']);
    expect(
      derivePathAnchors('The Notion sweep (notion-poll.job.ts) writes rows.')
    ).toEqual(['**/notion-poll.job.ts']);
  });

  it('keeps a home path as written', () => {
    expect(
      derivePathAnchors(
        'Claude Code loads user-scope `mcpServers` from `~/.claude.json`, not from ~/.claude/settings.json.'
      )
    ).toEqual(['~/.claude.json', '~/.claude/settings.json']);
  });

  it('keeps an explicit glob that names a literal directory or stem', () => {
    expect(
      derivePathAnchors('Plans live under docs/**/*PLAN*.md and nowhere else.')
    ).toEqual(['docs/**/*PLAN*.md']);
    expect(
      derivePathAnchors('Everything in packages/cli/src/hooks/ is hand-styled.')
    ).toEqual(['packages/cli/src/hooks/**']);
  });

  it('refuses patterns that would fire on most edits', () => {
    expect(derivePathAnchors('Every *.md file gets a title.')).toEqual([]);
    expect(derivePathAnchors('Never touch **/*.ts without tests.')).toEqual([]);
    expect(
      derivePathAnchors('index.ts re-exports; types.ts holds the shapes.')
    ).toEqual([]);
    expect(
      derivePathAnchors('a README.md and a package.json sit at the root')
    ).toEqual([]);
  });

  it('ignores URLs, package names and a bare ratio', () => {
    expect(
      derivePathAnchors(
        'The logo is at https://gethrbr.com/media/harbor-logo.png; use @prisma/client; 3/5 passed.'
      )
    ).toEqual([]);
  });

  it('rewrites a machine home directory and drops other absolute paths', () => {
    expect(
      derivePathAnchors(
        'Edit /Users/someone/.harbor/guardrails.synced.json, never /etc/hosts.conf'
      )
    ).toEqual(['~/.harbor/guardrails.synced.json']);
  });

  it('reads a dotfile with its directory, not the directory', () => {
    expect(
      derivePathAnchors(
        'LOCAL_DEMO_MODE=true in packages/backend/.env turns every cron off.'
      )
    ).toEqual(['packages/backend/.env']);
  });

  it('ignores bold markdown, prose slashes and CSS classes', () => {
    expect(
      derivePathAnchors(
        'Moved to **gethrbr/context-tax**; rejected sloganed problem/offer/"reply in" templates; reuse the primitives .sechead/.cap/.rise instead.'
      )
    ).toEqual([]);
  });

  it('keeps a directory written in quotes', () => {
    expect(
      derivePathAnchors(
        "HTTP requests go into 'app/lib/api/' using React Query."
      )
    ).toEqual(['app/lib/api/**']);
  });

  it('drops a checkout under home and keeps what is under it', () => {
    expect(
      derivePathAnchors(
        'Verify against the ~/harbor tree; tokens mirror ~/harbor/packages/frontend/app/app.css; clone ~/context-tax for the CLI.'
      )
    ).toEqual(['packages/frontend/app/app.css']);
  });

  it('does not read a framework name as a file', () => {
    expect(
      derivePathAnchors('Next.js metadata merges shallowly, and Node.js too.')
    ).toEqual([]);
  });

  it('refuses a generic basename under generic directories only', () => {
    expect(derivePathAnchors('context-tax scans from src/index.ts.')).toEqual(
      []
    );
    expect(
      derivePathAnchors('Sessions live in packages/mcp-server/src/index.ts.')
    ).toEqual(['packages/mcp-server/src/index.ts']);
  });

  it('refuses a bare dotdir under home but keeps a path inside it', () => {
    expect(
      derivePathAnchors(
        'The CLI reads ~/.harbor at runtime; ~/.harbor/bin is refreshed only by init.'
      )
    ).toEqual(['~/.harbor/bin']);
  });

  it('refuses a glob with more wildcards than it could ever need', () => {
    expect(derivePathAnchors('Edit src/*ab*cd*.ts, never by hand.')).toEqual(
      []
    );
    expect(derivePathAnchors('Edit src/ab*cd*.ts, never by hand.')).toEqual([
      'src/ab*cd*.ts',
    ]);
  });

  it('caps the list and de-duplicates', () => {
    const body = Array.from(
      { length: 10 },
      (_, i) => `see src/a/f${i}.ts and src/a/f0.ts`
    ).join(' ');
    const anchors = derivePathAnchors(body);
    expect(anchors).toHaveLength(6);
    expect(new Set(anchors).size).toBe(6);
  });
});

describe('path anchors · matching the file the agent touched', () => {
  it('matches a relative pattern at any depth, case-insensitively', () => {
    expect(
      anchorMatches(
        'packages/cli/src/hooks/**',
        'packages/cli/src/hooks/_shared.mjs'
      )
    ).toBe(true);
    expect(
      anchorMatches(
        'packages/cli/src/hooks/**',
        'repo/packages/cli/src/hooks/x.mjs'
      )
    ).toBe(true);
    expect(
      anchorMatches('**/nav-main.tsx', 'src/components/Nav-Main.tsx')
    ).toBe(true);
    expect(anchorMatches('notes/**/*SPEC*.md', 'notes/eng/HELPSSPEC.md')).toBe(
      true
    );
    expect(anchorMatches('notes/**/*SPEC*.md', 'notes/SPEC.md')).toBe(true);
  });

  it('does not match a different file or a partial segment', () => {
    expect(anchorMatches('**/nav-main.tsx', 'src/nav-main.tsx.bak')).toBe(
      false
    );
    expect(anchorMatches('**/nav-main.tsx', 'src/subnav-main.tsx')).toBe(false);
    expect(
      anchorMatches('packages/cli/src/hooks/**', 'packages/cli/src/index.ts')
    ).toBe(false);
    expect(anchorMatches('notes/**/*SPEC*.md', 'notes/other.md')).toBe(false);
  });

  it('matches a home pattern only in its ~ form', () => {
    expect(anchorMatches('~/.claude.json', '~/.claude.json')).toBe(true);
    expect(anchorMatches('~/.claude.json', 'repo/~/.claude.json')).toBe(false);
  });

  it('matches a directory pattern for everything under it, a file exactly', () => {
    expect(
      anchorMatches('~/.claude/projects', '~/.claude/projects/-x/abc.jsonl')
    ).toBe(true);
    expect(anchorMatches('~/.harbor/bin', '~/.harbor/bin/harbor')).toBe(true);
    expect(anchorMatches('~/.harbor/bin', '~/.harbor/binary')).toBe(false);
    expect(anchorMatches('notes/REBUILD.md', 'notes/REBUILD.md/other')).toBe(
      false
    );
  });

  // A pattern is matched on the request thread of every pull,
  // against a path the client chose. Measured against a missing 1,024-char
  // path: an eighth `**` took 87 s, a fourth 4.8 s, three `*` in one segment
  // 185 ms.
  it('answers stacked wildcards at once, by collapsing or refusing them', () => {
    const deep = `a/${'x/'.repeat(500)}b.tsx`;
    const stacked = (): void => {
      expect(anchorMatches('a/**/**/**/**/**/**/**/**/b.ts', deep)).toBe(false);
      expect(anchorMatches('a/**/b/**/c/**/d.ts', deep)).toBe(false);
      expect(anchorMatches('src/*a*a*a*.ts', `src/${'a'.repeat(1_024)}!`)).toBe(
        false
      );
    };
    expect(bestOfThree(stacked)).toBeLessThan(100);
    // Repeats collapse to one `**`, which still names what they named.
    expect(anchorMatches('a/**/**/**/**/**/**/**/**/b.ts', 'a/x/y/b.ts')).toBe(
      true
    );
    // A third `**`, or a third `*` in one segment, is refused outright.
    expect(anchorMatches('a/**/b/**/c/**/d.ts', 'a/b/c/d.ts')).toBe(false);
    expect(anchorMatches('src/*a*a*.ts', 'src/aaa.ts')).toBe(false);
    expect(anchorMatches('src/a*a*.ts', 'src/aaa.ts')).toBe(true);
  });

  it('refuses a path with a segment no file system allows', () => {
    expect(anchorMatches('**/b.ts', `${'x'.repeat(256)}/b.ts`)).toBe(false);
    expect(anchorMatches('**/b.ts', `${'x'.repeat(255)}/b.ts`)).toBe(true);
  });

  it('picks the atoms whose anchors name the path', () => {
    const atoms = [
      { id: 'a', anchors: { paths: ['**/nav-main.tsx'], v: 1 } },
      { id: 'b', anchors: { paths: ['docs/**'], v: 1 } },
      { id: 'c' },
      { id: 'd', anchors: { paths: [], v: 1 } },
    ];
    expect(anchoredAtoms(atoms, 'src/nav-main.tsx').map((a) => a.id)).toEqual([
      'a',
    ]);
    expect(anchoredAtoms(atoms, '')).toEqual([]);
  });
});

describe('path anchors · what the sweep and the upsert keep', () => {
  const live = { type: 'convention', body: 'rule', reverted: false };

  it('wants anchors on a live rule with none, or with an older version', () => {
    expect(atomNeedsPathAnchors(live)).toBe(true);
    expect(
      atomNeedsPathAnchors({
        ...live,
        anchors: { paths: [], v: PATH_ANCHOR_VERSION - 1 },
      })
    ).toBe(true);
    expect(
      atomNeedsPathAnchors({
        ...live,
        anchors: { paths: [], v: PATH_ANCHOR_VERSION },
      })
    ).toBe(false);
    expect(atomNeedsPathAnchors({ ...live, reverted: true })).toBe(false);
    expect(atomNeedsPathAnchors({ ...live, type: 'skill' })).toBe(false);
  });

  it('keeps anchors across a same-body upsert and drops them on an edit', () => {
    const prev = { body: 'rule', anchors: { paths: ['**/x.ts'], v: 1 } };
    expect(keptAnchors(prev, 'rule')).toEqual({ anchors: prev.anchors });
    expect(keptAnchors(prev, 'rule, edited')).toEqual({});
    expect(keptAnchors(undefined, 'rule')).toEqual({});
  });
});

describe('path anchors · the names a pulled file holds', () => {
  it('reads the basename and the identifiers, not the words', () => {
    expect(
      fileNames(
        "Reading packages/backend/prisma/migrations/0001_add/migration.sql (prisma migrations)\nimport { resolveWidgetToken } from './token';\nconst key = process.env.GEMINI_API_KEY; // safari cookie storage"
      )
    ).toEqual([
      'migration.sql',
      'resolveWidgetToken',
      'process.env.GEMINI_API_KEY',
    ]);
  });

  it('refuses a name that carries a hash', () => {
    expect(
      fileNames(
        'cache under build_4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c, read buildCache'
      )
    ).toEqual(['buildCache']);
  });

  it('reads a name that opens with an underscore or a digit', () => {
    expect(
      fileNames(
        'Reading packages/cli/src/hooks/_shared.mjs\nfrom pkg/__init__.py and pages/_app.tsx, after db/0001_init.sql; 0.6.10 on 2026-10-25 in __dirname'
      )
    ).toEqual(['_shared.mjs', '__init__.py', '_app.tsx', '0001_init.sql']);
  });

  it('keeps one spelling of a name that differs only in case', () => {
    expect(
      fileNames('const WidgetToken = widgetToken ?? WIDGET_TOKEN;')
    ).toEqual(['WidgetToken', 'WIDGET_TOKEN']);
  });
});

describe('path anchors · the facts that name a pulled file', () => {
  const pick = (
    bodies: string[],
    text: string,
    path = 'src/widgets/render.ts'
  ): string[] =>
    factsNamingFile(
      bodies.map((body) => ({ body })),
      { path, text, maxDf: 10, minNames: 2, held: () => false, score: () => 1 }
    ).picked.map(({ fact }) => fact.body);

  it('does not count a name twice for its two spellings', () => {
    expect(
      pick(
        ['Rotate the widgetToken every 24 hours'],
        'Reading src/widgets/render.ts\nimport { WidgetToken } from "./t";\nconst t = widgetToken();'
      )
    ).toEqual([]);
  });

  it('does not count a dotted name and its own tail as two', () => {
    const text =
      'Reading src/widgets/render.ts\nconst base = config.apiBase;\nfetch(apiBase + path, resolveWidgetToken());';
    expect(
      pick(['Point config.apiBase at the proxy, never the host'], text)
    ).toEqual([]);
    expect(
      pick(['config.apiBase is read once; resolveWidgetToken caches'], text)
    ).toEqual(['config.apiBase is read once; resolveWidgetToken caches']);
  });

  it('serves a fact that names a file with no extension', () => {
    expect(
      pick(
        ['The Dockerfile pins node:22-slim, never latest', 'Pin every image'],
        'Reading Dockerfile\nFROM node:22-slim\nRUN npm ci',
        'Dockerfile'
      )
    ).toEqual(['The Dockerfile pins node:22-slim, never latest']);
  });

  it('does not serve by its own name a fact anchored to another file', () => {
    const facts = [
      {
        body: 'Bump the version in packages/cli/package.json with every hook change',
        anchors: {
          paths: ['packages/cli/package.json'],
          v: PATH_ANCHOR_VERSION,
        },
      },
      { body: 'Never hand-edit the lockfile next to a package.json' },
    ];
    const bodies = (path: string): string[] =>
      factsNamingFile(facts, {
        path,
        text: `Reading ${path}\n{ "name": "api" }`,
        maxDf: 10,
        minNames: 2,
        held: () => false,
        score: () => 1,
      }).picked.map(({ fact }) => fact.body);
    expect(bodies('apps/api/package.json')).toEqual([
      'Never hand-edit the lockfile next to a package.json',
    ]);
    expect(bodies('/repo/packages/cli/package.json')).toEqual([
      'Bump the version in packages/cli/package.json with every hook change',
      'Never hand-edit the lockfile next to a package.json',
    ]);
  });
});

describe("path anchors · the file's own name", () => {
  it('is the basename, a one-letter extension included', () => {
    expect(fileOwnName('src/include/ringbuf.h')).toBe('ringbuf.h');
    expect(fileOwnName('x.c')).toBe('x.c');
    expect(fileOwnName('packages/cli/README.md')).toBe('README.md');
  });

  it('is nothing for a generic stem, a dotfile or a version', () => {
    expect(fileOwnName('src/index.ts')).toBeNull();
    expect(fileOwnName('packages/backend/.env')).toBeNull();
    expect(fileOwnName('releases/v1.2')).toBeNull();
  });

  it('is the name of a file with no extension whose shape says which file', () => {
    expect(fileOwnName('Dockerfile')).toBe('Dockerfile');
    expect(fileOwnName('packages/backend/Makefile')).toBe('Makefile');
    expect(fileOwnName('.github/CODEOWNERS')).toBe('CODEOWNERS');
    expect(fileOwnName('.gitignore')).toBe('.gitignore');
    expect(fileOwnName('packages/cli/.npmrc')).toBe('.npmrc');
  });

  it('is nothing for a script, a word or a generic dotfile', () => {
    expect(fileOwnName('packages/cli/bin/harbor')).toBeNull();
    expect(fileOwnName('LICENSE')).toBeNull();
    expect(fileOwnName('VERSION')).toBeNull();
    expect(fileOwnName('.env')).toBeNull();
    expect(fileOwnName('.rc')).toBeNull();
  });

  it('is nothing for a generic test or type file, or for Profile', () => {
    expect(fileOwnName('src/index.test.ts')).toBeNull();
    expect(fileOwnName('dist/index.d.ts')).toBeNull();
    expect(fileOwnName('src/config.spec.ts')).toBeNull();
    expect(fileOwnName('docs/Profile')).toBeNull();
    expect(fileOwnName('src/auth.controller.ts')).toBe('auth.controller.ts');
    expect(fileOwnName('src/widget.test.ts')).toBe('widget.test.ts');
    expect(fileOwnName('Jenkinsfile')).toBe('Jenkinsfile');
  });
});
