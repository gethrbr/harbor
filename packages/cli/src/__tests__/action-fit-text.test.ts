// The command as the fit check may read it. The one request that
// carries a command blanks what looks like a secret by where it sits, not only by its format.

import { describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported on purpose: the FILE the hook loads.
import { fitCommandText } from '../../hooks/_action-rules.mjs';

const text = (action: string, command: string): string => fitCommandText(action, command) as string;

describe('fitCommandText', () => {
  it('blanks secret-named assignments, value flags and auth headers, and keeps the program', () => {
    const out = text(
      'deploy',
      `DB_PASSWORD=hunter2 GITHUB_TOKEN="abc def" aws ssm put-parameter --name /p/x --value s3cr3t --type SecureString && curl -H "Authorization: Bearer xyz123" https://x`
    );
    for (const leaked of ['hunter2', 'abc def', 's3cr3t', 'xyz123']) expect(out).not.toContain(leaked);
    expect(out).toContain('aws ssm put-parameter --name /p/x --value [REDACTED]');
    expect(out).toContain('DB_PASSWORD=[REDACTED]');
  });

  it('blanks every quoted string and heredoc body on a secrets call', () => {
    const out = text('secrets', `gh secret set API_KEY --repo acme/x <<'EOF'\nplain-value-123\nEOF\necho "other-value"`);
    expect(out).not.toContain('plain-value-123');
    expect(out).not.toContain('other-value');
    expect(out).toContain('gh secret set API_KEY --repo acme/x');
  });

  it('blanks user flags, short passwords, secret headers and URL credentials', () => {
    const out = text(
      'db-change',
      `mysql -uroot -phunter2 db -e 'select 1'; curl -u ops:pw1 -H 'Cookie: sid=abc' -H "X-Session-Id: s99" https://bob:pw2@x.io/a; psql postgresql://app:pw3@db:5432/d -c "insert into t values (1)"`
    );
    for (const leaked of ['hunter2', 'ops:pw1', 'sid=abc', 's99', 'bob:pw2', 'app:pw3']) expect(out).not.toContain(leaked);
    expect(out).toContain("-e 'select 1'");
    expect(out).toContain('insert into t values (1)');
  });

  it('blanks strictly for every action when the call also handles a secret', () => {
    const out = fitCommandText(['push-merge', 'secrets'], `echo "ghp-like-but-unknown" | gh secret set X && git push`) as string;
    expect(out).not.toContain('ghp-like-but-unknown');
    expect(out).toContain('git push');
  });

  it('keeps an ordinary command whole, cut to 2,000 characters', () => {
    expect(text('push-merge', 'git push -u origin feat/x')).toBe('git push -u origin feat/x');
    expect(text('spend', `node bench.mjs ${'a'.repeat(3000)}`)).toHaveLength(2000);
  });
});
