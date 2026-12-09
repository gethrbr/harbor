// The programs a rule's forbidden command may start with. The broken-rule check
// builds matchers only for these, and the command cache keeps only segments that
// run one of them, so the two read the same list.

export const RULE_PROGRAMS: ReadonlySet<string> = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'node', 'deno', 'tsc', 'tsx',
  'git', 'gh', 'prisma', 'drizzle-kit', 'docker', 'docker-compose', 'kubectl', 'helm', 'terraform', 'tofu',
  'rm', 'sudo', 'chmod', 'chown', 'mv', 'cp', 'curl', 'wget', 'brew', 'make', 'pkill', 'kill', 'killall', 'launchctl',
  'pip', 'pip3', 'python', 'python3', 'poetry', 'uv', 'pipenv', 'cargo', 'go', 'bundle', 'rails', 'rake', 'gem',
  'mvn', 'gradle', 'java', 'javac', 'psql', 'mysql', 'redis-cli', 'aws', 'gcloud', 'az', 'vercel', 'netlify', 'firebase', 'supabase', 'fly', 'heroku',
  'eslint', 'prettier', 'jest', 'vitest', 'playwright', 'cypress',
]);
