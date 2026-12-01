process.env.USE_BULLMQ_QUEUE = 'false';
delete process.env.REDIS_HOST;

process.env.KG_PG_SOURCE_OF_TRUTH = 'false';

process.env.LOCAL_DEMO_MODE = 'false';

for (const name of [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_APP_REDIRECT_URI',
]) {
  process.env[name] = '';
}

if (
  process.env.JEST_DB_PER_WORKER === '1' &&
  process.env.DATABASE_URL &&
  process.env.JEST_WORKER_ID
) {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `${url.pathname}_w${process.env.JEST_WORKER_ID}`;
  process.env.DATABASE_URL = url.toString();
}
