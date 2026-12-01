// Which guarded actions a tool call takes, on the
// machine. Cases are real command shapes from this repo's own agent history (dev half).

import { describe, expect, it } from 'vitest';

import { callText, commandActions, mcpActions, namesMatch } from '../hooks/_action-command.mjs';

const noSpend = { spendReason: () => null };
const acts = (command: string): string[] => commandActions(command, '/', noSpend).map((a: { action: string }) => a.action);

describe('commandActions: programs, not strings', () => {
  it.each([
    ['cd /x && gh pr merge 316 --merge 2>&1 | tail -1', ['push-merge']],
    ['git -C /a/b push origin fix/x 2>&1 | tail -1', ['push-merge']],
    ['gh pr create --base master --title x --body y', ['push-merge']],
    ['gh run rerun 42603967088 --repo gethrbr/harbor --failed', ['deploy']],
    ['gh workflow run deploy-prod.yml --ref master', ['deploy']],
    ['cd ~/harbor && terraform -chdir=infra/environments/prod apply -target=x', ['deploy']],
    ['aws ssm put-parameter --name /p/x --value y --type SecureString --overwrite', ['deploy', 'secrets']],
    ['npm run deploy', ['deploy']],
    ['npx prisma migrate dev --name x', ['db-change']],
    ['docker exec pg psql -U postgres -d d -c "delete from workspaces where id=1"', ['db-change', 'delete-data']],
    ['psql "postgresql://x@localhost/d" -Atc "insert into t (id) values (1)"', ['db-change']],
    ['git reset --hard origin/master', ['delete-data']],
    ['git stash', ['delete-data']],
    ['rm -rf packages/backend/src', ['delete-data']],
    ['pkill -f "cdxposts"', ['delete-data']],
    ['P=$(lsof -ti tcp:3077); kill $P', ['delete-data']],
    ['git tag harborloop-v0.6.26 d9211a && git push origin harborloop-v0.6.26', ['push-merge', 'publish-release']],
    ['gh release create harborloop-v0.6.24 --verify-tag --title h', ['publish-release']],
    ['npm publish --access public', ['publish-release']],
    ['curl -X POST https://hooks.slack.com/services/x -d @m.json', ['send-outside']],
    ['gh pr comment 329 --body "@harbor review"', ['send-outside']],
    ['cat packages/backend/.env', ['secrets']],
    ['echo $OPENAI_API_KEY', ['secrets']],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });

  it.each([
    'cat > f <<EOF\ngit push origin master\nEOF',
    'git commit -q -m "git push origin master"',
    'git stash list',
    'npx prisma migrate status',
    'git push --dry-run origin x',
    'docker exec pg psql -U postgres -d d -c "select count(*) from workspaces"',
    'psql -d d -Atc "select a from t; select b from u"',
    'psql -d d -c "\\d conventions"',
    'rm -rf /private/tmp/x',
    'grep -c FOO packages/backend/.env',
    'URL=$(grep "^DATABASE_URL=" .env | cut -d= -f2-) && echo ok',
    'cat .env.example',
    'gh run list --limit 3',
    'gh pr view 3 --json state',
    'terraform plan',
    'npm test',
  ])('takes no guarded action: %s', (command) => {
    expect(acts(command)).toEqual([]);
  });

  it('adds spend from the spend check, and never throws', () => {
    expect(commandActions('node x.mjs', '/', { spendReason: () => 'model:claude-haiku-5-5' })).toEqual([
      { action: 'spend', why: 'model:claude-haiku-5-5' },
    ]);
    expect(commandActions(undefined as unknown as string, '/')).toEqual([]);
  });
});

describe('mcpActions: by tool name', () => {
  it.each([
    ['mcp__claude_ai_Gmail__send_message', ['send-outside']],
    ['mcp__claude_ai_Gmail__reply', ['send-outside']],
    ['mcp__claude_ai_Apollo_io__apollo_emailer_messages_send_now', ['send-outside']],
    ['mcp__claude_ai_Apollo_io__apollo_people_bulk_match', ['spend']],
    ['mcp__notion__notion-delete-pages', ['delete-data']],
    ['mcp__github__merge_pull_request', ['push-merge']],
    ['mcp__claude_ai_Gmail__create_draft', []],
    ['mcp__claude_ai_Gmail__delete_draft', []],
    ['mcp__harbor__harbor_record_learning', []],
    ['mcp__notion__notion-update-page', []],
  ])('%s', (tool, expected) => {
    expect(mcpActions(tool, {}).map((a: { action: string }) => a.action)).toEqual(expected);
  });

  it('a database tool writes only when its SQL does', () => {
    expect(mcpActions('mcp__postgres__execute_sql', { sql: 'select 1' })).toEqual([]);
    expect(mcpActions('mcp__postgres__execute_sql', { sql: 'drop table t' }).map((a: { action: string }) => a.action)).toEqual(['db-change']);
  });
});

describe('namesMatch', () => {
  it('a rule that names nothing applies to every call taking the action', () => {
    expect(namesMatch([], 'git push')).toBe(true);
  });
  it('needs every word of one name, in any order and spelling of flags', () => {
    expect(namesMatch(['terraform apply'], 'cd x && terraform -chdir=y apply')).toBe(true);
    expect(namesMatch(['gh run rerun'], 'gh run list')).toBe(false);
    expect(namesMatch(['gmail send'], callText('mcp__claude_ai_Gmail__send_message', { to: 'x' }))).toBe(true);
  });
});

describe('a read that cannot show a credential is not a secret', () => {
  it.each([
    'grep -iE "^PORT=|^API_URL=" packages/backend/.env',
    'grep -o "^[A-Z_]*=" packages/backend/.env',
    "grep -o 'DATABASE_URL=[^@]*@' .env | sed 's/:[^:@]*@/:***@/'",
    'echo "${KEYS[@]}" > keys.txt',
  ])('says nothing about %j', (command) => {
    expect(acts(command)).toEqual([]);
  });

  it.each(['cat .env', 'grep ANTHROPIC_API_KEY .env', 'grep DATABASE_URL .env', 'echo $ANTHROPIC_API_KEY', 'echo ${GITHUB_TOKEN}'])(
    'still pauses %j',
    (command) => {
      expect(acts(command)).toContain('secrets');
    }
  );
});

describe('a delete inside a temp folder the command moved to is not delete-data', () => {
  it.each([
    ['cd /private/tmp/claude-501/x/scratchpad && rm -f req.jsonl', '/Users/x/repo'],
    ['S=/private/tmp/c/scratchpad; cd $S && rm -rf run', '/Users/x/repo'],
    ['rm -f req.jsonl', '/private/tmp/c/scratchpad'],
  ])('says nothing about %j', (command, cwd) => {
    expect(commandActions(command, cwd, noSpend).map((a: { action: string }) => a.action)).toEqual([]);
  });

  it.each([
    ['cd /Users/x/repo && rm -rf packages/backend/src', '/private/tmp/c/scratchpad'],
    ['cd ../x && rm a.ts', '/private/tmp/c/scratchpad'],
    ['rm -rf packages/backend/src', '/Users/x/repo'],
  ])('still pauses %j', (command, cwd) => {
    expect(commandActions(command, cwd, noSpend).map((a: { action: string }) => a.action)).toContain('delete-data');
  });
});
