// QA: a forbidden command that only appears as text (in quotes, a heredoc,
// a commit message, a comment) is not a run of it. A real run still counts.

import { describe, expect, it } from 'vitest';

import { forbiddenPatterns } from '../knowledge/broken.js';
import { commandSegments } from '../knowledge/history.js';

/** The programs (with their first operand) a command really runs, as the broken check sees them. */
const runs = (command: string): string[] =>
  commandSegments(command, '/Users/dev/code/app').map((segment) => [segment.program, ...segment.argv.slice(0, 1)].join(' '));

describe('a forbidden command that is only text', () => {
  it.each([
    ['inside double quotes', 'echo "npm install"'],
    ['inside single quotes piped on', "echo 'npm install' | pbcopy"],
    ['in a grep pattern', 'grep -rn "npm install" .'],
    ['in a commit message', 'git commit -m "docs: never npm install here"'],
    ['in a commit message heredoc', "git commit -m \"$(cat <<'EOF'\nfix: npm install broke the lockfile\nEOF\n)\""],
    ['in a heredoc body', 'cat > notes.md <<EOF\nnpm install\nEOF'],
    ['in a gh pr body heredoc', "gh pr create --title x --body \"$(cat <<'EOF'\nRun npm install first\nEOF\n)\""],
    ['in a shell comment', 'ls # npm install'],
    ['in an alias definition', "alias ni='npm install'"],
    ['as an echo inside bash -c', "bash -c 'echo npm install'"],
  ])('%s: %s', (_label, command) => {
    expect(runs(command).filter((run) => run.startsWith('npm'))).toEqual([]);
  });
});

describe('a real run still counts', () => {
  it.each([
    ['plain', 'npm install'],
    ['after cd', 'cd web && npm install'],
    ['through bash -c', "bash -c 'npm install'"],
    ['with an env prefix', 'CI=1 npm install'],
    ['by the short alias', 'npm i'],
    ['under time', 'time npm install'],
    ['under sudo', 'sudo npm install'],
    ['under env', 'env CI=1 npm install'],
    ['under nohup in the background', 'nohup npm install &'],
    ['in a command substitution', 'echo "$(npm install)"'],
    ['in a subshell', '(cd web && npm install)'],
    ['through xargs', 'echo web | xargs -I{} npm install --prefix {}'],
  ])('%s: %s', (_label, command) => {
    expect(runs(command).some((run) => run.startsWith('npm'))).toBe(true);
  });
});

describe('reading the forbid from the rule', () => {
  it('a rule that says to use a command is not read as forbidding it', () => {
    expect(forbiddenPatterns('Always run `npm install` after pulling.')).toEqual([]);
  });

  it('"no longer" wording that allows a command again is not a forbid', () => {
    expect(forbiddenPatterns('You no longer need to avoid `npm install`; it is fine now.')).toEqual([]);
  });

  it('a forbid quoted as an example of a bad rule is not a forbid', () => {
    expect(forbiddenPatterns('A bad rule looks like "never run `git status`", so do not write rules like that.')).toEqual([]);
  });
});
