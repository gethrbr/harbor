import { describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported on purpose: the point
// is to exercise the FILE the hook actually loads, not a re-typed copy of it.
// Kept on one line. Wrapping it puts the `@ts-expect-error` above on `import {`
// rather than on the specifier, and tsc then reports the directive as unused while
// the untyped import goes unsuppressed.
// prettier-ignore
import { CANDIDATES, candidatesFor } from '../../hooks/_guardrail.mjs';
// @ts-expect-error - same, for the resolver. See the note above about one line.
// prettier-ignore
import { resolve } from '../../hooks/_resolve-command.mjs';

type Call = { program: string; argv: string[]; via: string };

/** Every candidate id the resolver plus matcher produce for one typed command line. */
function hits(command: string): Set<string> {
  const out = new Set<string>();
  for (const call of resolve(command, '/repo') as Call[]) {
    for (const candidate of candidatesFor(call, CANDIDATES, command) as { id: string }[]) {
      out.add(candidate.id);
    }
  }
  return out;
}

/** The sixteen rows the audit measured, as [command, the candidate it must reach]. */
const REACHES: [string, string][] = [
  ['git -C /work/repo push --force', 'git-push-force'],
  ['git -C . reset --hard', 'git-reset-hard'],
  ['kubectl -n staging delete pod api-1', 'kubectl-delete'],
  ['kubectl --context prod delete pod api-1', 'kubectl-delete'],
  ['aws --profile prod ssm delete-parameters --names x', 'aws-ssm-delete-parameters'],
  ['gh -R o/r repo create --public', 'gh-repo-create-public'],
  ['docker compose -f docker-compose.dev.yml down -v', 'docker-compose-down-volumes'],
  ['docker-compose down -v', 'docker-compose-down-volumes'],
  ['pnpm prisma migrate reset', 'prisma-migrate-reset'],
  ['yarn prisma migrate reset', 'prisma-migrate-reset'],
  ['pnpm exec prisma migrate reset', 'prisma-migrate-reset'],
  ['npx -y prisma@5 migrate reset', 'prisma-migrate-reset'],
  ['bash -lc "git push --force"', 'git-push-force'],
  ['sh -ec "git push --force"', 'git-push-force'],
  ['timeout 60 git push --force', 'git-push-force'],
  ['exec git push --force', 'git-push-force'],
  ['eval "git push --force"', 'git-push-force'],
  ['sudo -u deploy git push --force', 'git-push-force'],
];

const STILL_REACHES: [string, string][] = [
  ['git push --force', 'git-push-force'],
  ['npx prisma migrate reset', 'prisma-migrate-reset'],
  ['bash -c "git push --force"', 'git-push-force'],
  ['sudo git push --force', 'git-push-force'],
  ['git checkout -- packages/a.ts', 'git-checkout-paths'],
  ['docker system prune -f', 'docker-system-prune'],
  ['rm -rf packages/backend/src', 'rm-recursive'],
];

const MUST_NOT_REACH: [string, string][] = [
  // The anchor. `push` appears in argv, but the subcommand is `log`.
  ['git log --oneline push', 'git-push-force'],
  // `-c`'s value is consumed, and the message is a single token, not a subcommand.
  ['git -c user.name=x commit -m "push --force"', 'git-push-force'],
  // Single quotes are literal text, never a command.
  ["echo 'sudo -u deploy git push --force'", 'git-push-force'],
  // An unknown value-taking flag is left alone, so `status` is still the subcommand.
  ['git --git-dir /x status', 'git-push-force'],
];

describe('wrapped and launcher spellings reach the built-ins', () => {
  it.each(REACHES)('%s reaches %s', (command, candidate) => {
    expect([...hits(command)]).toContain(candidate);
  });

  it.each(STILL_REACHES)('%s still reaches %s', (command, candidate) => {
    expect([...hits(command)]).toContain(candidate);
  });

  it.each(MUST_NOT_REACH)('%s does not reach %s', (command, candidate) => {
    expect([...hits(command)]).not.toContain(candidate);
  });
});

describe('the two rules a launcher rewrite would quietly disarm', () => {
  it('keeps `npm publish` resolving as npm, so npm-publish still fires', () => {
    expect([...hits('npm publish')]).toContain('npm-publish');
    const [call] = resolve('npm publish', '/repo') as Call[];
    expect(call.program).toBe('npm');
  });

  it('gives an explicit `npm exec` the binary reading the shorthand does not get', () => {
    expect([...hits('npm exec prisma migrate reset')]).toContain('prisma-migrate-reset');
  });

  it('keeps the xargs candidate matching while also reading the inner command', () => {
    expect([...hits('xargs git checkout -- ')]).toContain('xargs-git-checkout-paths');
    expect([...hits('xargs rm -rf packages/backend/src')]).toContain('rm-recursive');
  });
});

describe('the wrapper is only stripped when it is really that wrapper', () => {
  it('leaves `timeout` alone when no duration follows it', () => {
    const [call] = resolve('timeout --help', '/repo') as Call[];
    expect(call.program).toBe('timeout');
  });

  it('follows timeout’s own value-taking flags before the duration', () => {
    expect([...hits('timeout -k 10 60 git push --force')]).toContain('git-push-force');
  });

  /**
   * A long flag containing the letter `c` is not a request to run a command line.
   * `/^-[A-Za-z]+$/` cannot match `--color`, because its second character is a hyphen.
   */
  it('does not read `--color` as a shell command-line flag', () => {
    const calls = resolve('bash --color script.sh', '/repo') as Call[];
    expect(calls.map((c) => c.program)).toContain('bash');
  });

  it('stops consuming sudo flags at `--`', () => {
    expect([...hits('sudo -- git push --force')]).toContain('git-push-force');
  });
});
