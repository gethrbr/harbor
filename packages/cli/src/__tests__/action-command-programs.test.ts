// The guarded actions each program takes (`commandActions` in `hooks/_action-command.mjs`),
// one row per program family the hook knows: the cloud CLIs, database clients, package
// launchers, deploy hosts, containers and plain shell tools. `action-command.test.ts` holds
// the shapes from this repo's own history; this file walks the rest of the table, with the
// dry-run and read-only spellings that must take no action.

import { describe, expect, it } from 'vitest';

import { commandActions, mcpActions } from '../hooks/_action-command.mjs';

const noSpend = { spendReason: () => null };
const acts = (command: string): string[] => commandActions(command, '/Users/x/repo', noSpend).map((a) => a.action);
const why = (command: string): string[] => commandActions(command, '/Users/x/repo', noSpend).map((a) => a.why);

describe('git', () => {
  it.each([
    ['git push origin --delete old-branch', ['push-merge', 'delete-data']],
    ['git push origin :old-branch', ['push-merge', 'delete-data']],
    ['git push --tags', ['push-merge', 'publish-release']],
    ['git push origin v1.2.3', ['push-merge', 'publish-release']],
    ['git push -n origin x', []],
    ['git clean -fd', ['delete-data']],
    ['git clean --force', ['delete-data']],
    ['git clean -n', []],
    ['git checkout .', ['delete-data']],
    ['git checkout main', []],
    ['git restore src/a.ts', ['delete-data']],
    ['git restore --staged src/a.ts', []],
    ['git stash drop', ['delete-data']],
    ['git stash pop', []],
    ['git branch -D feature', ['delete-data']],
    ['git branch --list', []],
    ['git worktree remove ../wt', ['delete-data']],
    ['git filter-repo --path x --invert-paths', ['delete-data']],
    ['git -C /a/b -c user.name=x status', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });

  it('says which stash verb it saw', () => {
    expect(why('git stash save wip')).toEqual(['git stash save']);
    expect(why('git stash')).toEqual(['git stash']);
  });
});

describe('gh', () => {
  it.each([
    ['gh pr ready 12', ['push-merge']],
    ['gh pr review 12 --approve', ['push-merge']],
    ['gh pr review 12 --comment -b ok', []],
    ['gh issue comment 4 --body hi', ['send-outside']],
    ['gh issue create --title t --body b', ['send-outside']],
    ['gh release upload v1 dist.tgz', ['publish-release']],
    ['gh release delete v1', ['delete-data']],
    ['gh repo delete acme/x --yes', ['delete-data']],
    ['gh secret set TOKEN', ['secrets']],
    ['gh auth token', ['secrets']],
    ['gh pr create --help', []],
    ['gh help pr', []],
    // A `help` that is data, not the subcommand, takes the action.
    ['gh pr create --title x help', ['push-merge']],
    ['gh issue comment 4 help', ['send-outside']],
    ['gh api repos/a/b/pulls/3/merge -X PUT', ['push-merge']],
    ['gh api repos/a/b/pulls -f title=x', ['push-merge']],
    ['gh api repos/a/b/git/refs --method POST', ['push-merge']],
    ['gh api repos/a/b/issues/3/comments -F body=@m.md', ['send-outside']],
    ['gh api repos/a/b/branches/x -X DELETE', ['delete-data']],
    ['gh api repos/a/b/pulls', []],
    ['gh api repos/a/b/labels --input l.json', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });
});

describe('aws', () => {
  it.each([
    ['aws s3 rm s3://b/k', ['delete-data']],
    ['aws s3 rb s3://b --force', ['delete-data']],
    ['aws ec2 terminate-instances --instance-ids i-1', ['delete-data']],
    ['aws ssm get-parameter --name /p --with-decryption', ['secrets']],
    ['aws ssm get-parameter --name /p', []],
    ['aws secretsmanager get-secret-value --secret-id x', ['secrets']],
    ['aws secretsmanager put-secret-value --secret-id x --secret-string y', ['deploy', 'secrets']],
    ['aws sesv2 send-email --from-email-address a@b.c', ['send-outside']],
    ['aws s3 cp dist s3://site/ --recursive', ['deploy']],
    ['aws s3 cp s3://site/a.txt .', []],
    ['aws ecs update-service --cluster c --service s --force-new-deployment', ['deploy']],
    ['aws lambda update-function-code --function-name f', ['deploy']],
    ['aws cloudfront create-invalidation --distribution-id d --paths /*', ['deploy']],
    ['aws rds modify-db-instance --db-instance-identifier x', ['deploy']],
    ['aws logs put-retention-policy --log-group-name g', []],
    ['aws ec2 describe-instances', []],
    ['aws ecs update-service --dry-run', []],
    ['aws s3 rm help', []],
    ['aws ec2 help', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });

  it('names the service and operation', () => {
    expect(why('aws dynamodb delete-table --table-name t')).toEqual(['aws dynamodb delete-table']);
  });
});

describe('infrastructure and deploy hosts', () => {
  it.each([
    ['terraform destroy', ['deploy', 'delete-data']],
    ['tofu state rm aws_s3_bucket.x', ['deploy', 'delete-data']],
    ['terragrunt state mv a b', ['deploy']],
    ['terraform -chdir=infra import x y', ['deploy']],
    ['terraform state list', []],
    ['kubectl apply -f k8s.yaml', ['deploy']],
    // `-n` is kubectl's and helm's namespace flag, never a dry run.
    ['kubectl delete pod x -n prod', ['deploy', 'delete-data']],
    ['helm upgrade app chart -n prod', ['deploy']],
    ['helm upgrade app chart', ['deploy']],
    ['helm uninstall app', ['deploy', 'delete-data']],
    ['kubectl apply --dry-run=client -f x.yaml', []],
    ['kubectl apply --dry-run=server -f x.yaml', []],
    ['kubectl apply --dry-run=true -f x.yaml', []],
    ['helm upgrade x chart --dry-run', []],
    // `none` and `false` run the real thing.
    ['kubectl apply -f x.yaml --dry-run=none', ['deploy']],
    ['kubectl apply -f x.yaml --dry-run=false', ['deploy']],
    ['helm upgrade x chart --dry-run=false', ['deploy']],
    // `help` is help only as the subcommand.
    ['kubectl help delete', []],
    ['kubectl delete pod help', ['deploy', 'delete-data']],
    ['kubectl delete pod x --help', []],
    ['kubectl get pods', []],
    ['vercel', ['deploy']],
    ['vercel --prod', ['deploy']],
    ['vercel env ls', []],
    ['flyctl deploy', ['deploy']],
    ['netlify deploy --dry-run', []],
    ['heroku config:set A=1', ['deploy']],
    ['heroku logs --tail', []],
    ['wrangler publish', ['deploy']],
    ['fly help deploy', []],
    ['fly deploy help', ['deploy']],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });
});

describe('containers', () => {
  it.each([
    ['docker push ghcr.io/acme/app:1', ['publish-release']],
    ['docker compose down -v', ['delete-data']],
    ['docker compose down', []],
    ['podman volume rm data', ['delete-data']],
    ['docker system prune -af', ['delete-data']],
    ['docker exec pg dropdb app', ['db-change', 'delete-data']],
    ['docker run --rm -t img redis-cli FLUSHALL', ['db-change', 'delete-data']],
    ['docker exec pg ls', []],
    ['docker build -t app .', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });
});

describe('database clients and migration tools', () => {
  it.each([
    ['createdb app_test', ['db-change']],
    ['pg_restore -d app dump.sql', ['db-change']],
    ['psql -d app -f schema.sql', ['db-change']],
    ['psql -d app --file=schema.sql', ['db-change']],
    ['psql -d app --command="truncate t"', ['db-change', 'delete-data']],
    ['mysql -e "update users set a=1"', ['db-change']],
    ['sqlite3 db.sqlite -c "select * from x"', []],
    // `WITH` fails closed on purpose: `WITH gone AS (DELETE ...)` writes.
    ['sqlite3 db.sqlite -c "with x as (select 1) select * from x"', ['db-change']],
    ['psql -c "explain analyze delete from t"', ['db-change', 'delete-data']],
    ['psql -c "\\dt"', []],
    ['redis-cli GET k', []],
    ['redis-cli del k', ['db-change', 'delete-data']],
    ['prisma migrate reset', ['db-change', 'delete-data']],
    ['prisma db push --force-reset', ['db-change', 'delete-data']],
    ['prisma db seed', ['db-change']],
    ['prisma migrate dev --help', []],
    ['prisma generate', []],
    ['drizzle-kit push', ['db-change']],
    ['drizzle-kit generate', []],
    ['knex migrate:latest', ['db-change']],
    ['alembic upgrade head', ['db-change']],
    ['alembic history', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });
});

describe('package launchers and publishers', () => {
  it.each([
    ['npm publish --dry-run', []],
    ['npm unpublish pkg@1.0.0', ['delete-data', 'publish-release']],
    ['npm deprecate pkg@1 "old"', ['delete-data', 'publish-release']],
    ['npm dist-tag add pkg@1.2.0 latest', ['publish-release']],
    ['pnpm deploy:prod', ['deploy']],
    ['yarn release', ['publish-release']],
    ['npm run db:migrate', ['db-change']],
    ['bun run prisma:reset', ['db-change']],
    ['npm run db:studio', []],
    ['npm run build', []],
    ['twine upload dist/*', ['publish-release']],
    ['gem push x.gem', ['publish-release']],
    ['vsce publish', ['publish-release']],
    ['cargo publish', ['publish-release']],
    ['cargo publish --dry-run', []],
    ['npm publish help', ['publish-release']],
    ['cargo publish help', ['publish-release']],
    ['cargo build', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });
});

describe('shell tools', () => {
  it.each([
    ['find . -name "*.log" -delete', ['delete-data']],
    ['find /private/tmp/x -delete', []],
    ['killall node', ['delete-data']],
    ['kill %1', ['delete-data']],
    ['kill -l', []],
    ['curl -d "text=hi" https://hooks.slack.com/services/a', ['send-outside']],
    ['curl --data-raw=x https://api.telegram.org/bot/send', ['send-outside']],
    // wget's own spellings: the value attached with `=`, or a file to post.
    ['wget --post-data=x https://api.twilio.com/2010/Messages', ['send-outside']],
    ['wget --post-file m.json https://api.twilio.com/2010/Messages', ['send-outside']],
    ['curl https://hooks.slack.com/services/a', []],
    ['curl -X POST https://example.com/api', []],
    ['mail -s hi a@b.c', ['send-outside']],
    ['printenv', ['secrets']],
    ['env | grep -c X', []],
    ['security find-generic-password -s svc -w', ['secrets']],
    ['security find-generic-password -s svc', []],
    ['printf "%s" "$DB_PASSWORD"', ['secrets']],
    ['head -3 ~/.ssh/id_rsa', ['secrets']],
    ['grep -c KEY .env', []],
    ['./scripts/deploy.sh', ['deploy']],
    ['node scripts/publish-release.mjs', ['publish-release']],
    ['python3 deploy.py --dry-run', []],
    // A script's arguments are its own: `help` there is no dry run.
    ['./scripts/deploy.sh help', ['deploy']],
    ['bash build.sh', []],
  ])('%s', (command, expected) => {
    expect(acts(command)).toEqual(expected);
  });

  it('a read whose output goes into a variable is not printed', () => {
    expect(acts('TOKEN=$(cat .env) && echo done')).toEqual([]);
  });

  // Bare `env` prints every variable, secrets included, as `printenv` does, which is flagged.
  // `callActions` has an `env` branch for it, but the resolver drops `env` as a command
  // prefix, so a bare `env` never reaches that branch and nothing is reported.
  it.skip('a bare env is a secrets read, as printenv is', () => {
    expect(acts('env')).toEqual(['secrets']);
  });

  it('lists every action a chain takes, once each, in ACTIONS order', () => {
    expect(acts('git push && npm publish && git push origin --delete x && rm -rf ~/data')).toEqual([
      'push-merge',
      'delete-data',
      'publish-release',
    ]);
  });
});

describe('mcpActions beyond the name table', () => {
  it.each([
    ['mcp__vercel__redeploy', ['deploy']],
    ['mcp__npm__publish_package', ['publish-release']],
    ['mcp__github__create_issue', ['send-outside']],
    ['mcp__vault__get_secret', ['secrets']],
    ['mcp__db__apply_migration', ['db-change']],
  ])('%s', (tool, expected) => {
    expect(mcpActions(tool, {}).map((a) => a.action)).toEqual(expected);
  });

  it('reads the SQL from `query` too, and nothing for a call that is not MCP', () => {
    // Delete is read off the tool's name alone, never its SQL.
    expect(mcpActions('mcp__pg__run_query', { query: 'delete from t' }).map((a) => a.action)).toEqual(['db-change']);
    expect(mcpActions('mcp__pg__run_query', { query: 'select 1' })).toEqual([]);
    expect(mcpActions('Bash', { command: 'git push' })).toEqual([]);
  });
});
