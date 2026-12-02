import { redactSecretsInString } from '@/lib/utils/secret-patterns';

describe('redactSecretsInString', () => {
  it('redacts an Anthropic API key embedded in prose (sk-ant- prefix not truncated)', () => {
    const out = redactSecretsInString(
      'caller sent prompt with key sk-ant-api03-abcDEF1234567890zzzzzzzz tail'
    );
    expect(out.wasRedacted).toBe(true);
    expect(out.text).toBe('caller sent prompt with key [REDACTED] tail');
  });

  it('redacts a GitHub PAT (classic) embedded in a stack trace string', () => {
    const stack =
      'Error: bad token\n  at github.fetch (ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789)';
    const out = redactSecretsInString(stack);
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain('ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    expect(out.text).toContain('[REDACTED]');
  });

  it('redacts a GitLab project access token', () => {
    const out = redactSecretsInString('GL=glpat-AbCdEfGhIjKlMnOpQrSt');
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain('glpat-AbCdEfGhIjKlMnOpQrSt');
  });

  it('redacts an OpenAI key without misclassifying the leading sk-ant- prefix', () => {
    const text =
      'two keys: sk-ant-api03-1234567890abcdefghij and sk-1234567890abcdefghij';
    const out = redactSecretsInString(text);
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain('sk-ant-api03');
    expect(out.text).not.toContain('sk-1234567890abcdefghij');
  });

  it('redacts a Bearer header value in case-insensitive shapes', () => {
    const out1 = redactSecretsInString(
      'Authorization: Bearer abcdefghijklmnopqrstuvwx'
    );
    expect(out1.wasRedacted).toBe(true);
    expect(out1.text).toContain('[REDACTED]');
    const out2 = redactSecretsInString(
      'authorization: bearer ZZZZZZZZZZZZZZZZZZZZZZZZ'
    );
    expect(out2.wasRedacted).toBe(true);
  });

  it('redacts a three-segment JWT in a log line', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const out = redactSecretsInString(`token=${jwt}; user=42`);
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain(jwt);
  });

  it('redacts generic api_key=… config-style strings (single + double-quoted + bare)', () => {
    const out = redactSecretsInString(
      'config: api_key="abcdefghijklmnop12345678" SECRET=zzzzzzzzzzzzzzzzzzzzzzzz'
    );
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain('abcdefghijklmnop12345678');
    expect(out.text).not.toContain('zzzzzzzzzzzzzzzzzzzzzzzz');
  });

  it('leaves ordinary prompt prose untouched (no false positives)', () => {
    const prose =
      'Please summarize this document. Make it concise and friendly.';
    const out = redactSecretsInString(prose);
    expect(out.wasRedacted).toBe(false);
    expect(out.text).toBe(prose);
  });

  it('redacts a PEM private key block (multi-line)', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA1234567890',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const out = redactSecretsInString(`leaked block:\n${pem}\ntail`);
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  // The unlabelled PKCS#8 header (`BEGIN PRIVATE KEY`, no
  // algorithm word) is what a GCP service-account JSON and Node's
  // `generateKeyPairSync` emit, and the pattern needed a word before PRIVATE.
  // Assembled at run time so the commit's secret scan does not read a key.
  it('redacts an unlabelled PKCS#8 private key, raw and JSON-escaped', () => {
    const marker = ['PRIVATE', 'KEY'].join(' ');
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const pem = `-----BEGIN ${marker}-----\n${body}\n-----END ${marker}-----`;
    const json = JSON.stringify({ private_key: `${pem}\n` });
    for (const text of [`leaked:\n${pem}\ntail`, json]) {
      const out = redactSecretsInString(text);
      expect(out.wasRedacted).toBe(true);
      expect(out.text).not.toContain(body);
    }
  });

  // CodeQL js/polynomial-redos: the PEM body was `[\s\S]*?`, so every header
  // of a text with many and no END scanned to the end of the text. The body
  // now stops at the next BEGIN.
  it('reads many PEM headers with no END in linear time, and still redacts a key after them', () => {
    const header = `-----BEGIN ${['PRIVATE', 'KEY'].join(' ')}-----`;
    const start = performance.now();
    redactSecretsInString(header.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(500);

    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const end = header.replace('BEGIN', 'END');
    const out = redactSecretsInString(
      `${header} cut\n${header}\n${body}\n${end}\ntail`
    );
    expect(out.text).not.toContain(body);
    expect(out.text).toContain('tail');
  });

  it('redacts a legacy encrypted PEM key, whose headers hold dashes', () => {
    const marker = ['RSA', 'PRIVATE', 'KEY'].join(' ');
    const body = 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA1234567890';
    const pem = `-----BEGIN ${marker}-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AB12\n\n${body}\n-----END ${marker}-----`;
    expect(redactSecretsInString(`x\n${pem}\ny`).text).toBe('x\n[REDACTED]\ny');
  });

  it('redacts a basic-auth password embedded in a URL', () => {
    const out = redactSecretsInString(
      'connecting to postgres://user:s3cr3tP@host:5432/db'
    );
    expect(out.wasRedacted).toBe(true);
    expect(out.text).not.toContain('s3cr3tP@');
  });

  it('redacts only the password, so the URL still reads as one', () => {
    expect(
      redactSecretsInString(
        'Invoice export could not reach postgres://ledger:NotARealPass0000@ledger-db.internal:5432/ledger'
      ).text
    ).toBe(
      'Invoice export could not reach postgres://ledger:[REDACTED]@ledger-db.internal:5432/ledger'
    );
  });

  it.each([
    [
      'a two-character password',
      'postgres://u:pw@host/db',
      'postgres://u:[REDACTED]@host/db',
    ],
    [
      'an empty user',
      'redis://:hunter2@cache:6379',
      'redis://:[REDACTED]@cache:6379',
    ],
    [
      'a raw @ in the password',
      'postgres://u:p@ss@host/db',
      'postgres://u:[REDACTED]@host/db',
    ],
    [
      'a slash, a plus and an equals sign',
      'postgres://app:abc/def+ghi=@db',
      'postgres://app:[REDACTED]@db',
    ],
    ['a hash', 'mysql://root:Pa#ssw0rd!@db', 'mysql://root:[REDACTED]@db'],
    ['brackets', 'amqp://u:pa[ss]@mq', 'amqp://u:[REDACTED]@mq'],
    [
      'a slash in a token',
      'https://user:tok/en@github.com',
      'https://user:[REDACTED]@github.com',
    ],
    [
      'an email later in the query',
      'https://api:k3y@host/users?email=a@b.com',
      'https://api:[REDACTED]@host/users?email=a@b.com',
    ],
    [
      'two URLs on one line',
      'a postgres://u:p1@h1/x and redis://:p2@h2',
      'a postgres://u:[REDACTED]@h1/x and redis://:[REDACTED]@h2',
    ],
    [
      'a long token for a password',
      `https://oauth2:${'A'.repeat(900)}@gitlab.com`,
      'https://oauth2:[REDACTED]@gitlab.com',
    ],
  ])('redacts a URL password with %s', (_label, raw, redacted) => {
    expect(redactSecretsInString(raw).text).toBe(redacted);
  });

  it('leaves a port followed by a path with an @ in it alone', () => {
    const text = 'see https://example.com:8080/users/@me';
    expect(redactSecretsInString(text)).toEqual({ text, wasRedacted: false });
  });

  it.each([
    [
      'OpenAI space key',
      'sk-proj-PtYgjmUhBel31iEl2hpChYgCfrL1spNxnyVmihA-_2O76UMFxFkM-R5Kjp1vR',
    ],
    [
      'OpenAI service account key',
      'sk-svcacct-a_2deFGH-9cdE3ghA7CDEf2Hab-dEF-hAbcd67GhaBcDe5g7A9C',
    ],
    ['OpenAI admin key', 'sk-admin-A1CDEfghaBCd_fGHab8DEfg3ABCDe9GhabC5efGh'],
    [
      'Anthropic key with an underscore',
      'sk-ant-api03-abCdEf6hAbc1eFghAb8d_FgHab6D-FGHabcdEfGhABC',
    ],
    ['Google API key', 'AIzaabCDefGhABcDEFGhABCd-FghA5CdE9GHaBc'],
    [
      'Google API key ending in a dash',
      'AIzaabCDefGhABcDEFGhABCd-FghA5CdE9GHaB-',
    ],
    ['npm token', 'npm_aBcdeFG7A9cD2FgHAb8De1gHABcD8fGHAbcD'],
    ['Hugging Face token', 'hf_0BcDeF6hAbcdefG5ABCdE1GHA5cdEFghaB'],
    [
      'Slack app token',
      'xapp-1-A1CDEFG7AB0-2345678901234-67efg123c56789a12de5678901e34ha78de123a5c7efg12b45678h012d45gh89',
    ],
    [
      'PyPI token',
      'pypi-AgEIcHlwaS5vcmca1CD4fGHaBcD23gHABcdEfgHAbcDe9GHa-CdEfg9aBcdEfGhAb0dE3GhaBcd',
    ],
  ])('redacts a whole %s (#4)', (_label, key) => {
    const out = redactSecretsInString(`export KEY ${key} and carry on`);
    expect(out).toEqual({
      text: 'export KEY [REDACTED] and carry on',
      wasRedacted: true,
    });
  });

  it.each([
    'task-runner-configuration-file',
    'AIzawhatever',
    'npm_config_cache',
    'hf_hub_download',
    'sk-proj-readme',
    'xapp-1-short',
  ])('leaves %j alone (#4)', (text) => {
    expect(redactSecretsInString(text)).toEqual({ text, wasRedacted: false });
  });

  /**
   * Security:
   * tokens for sources Harbor itself connects, and AWS's other two shapes,
   * crossed the scrubber whole into atoms, prompts and logs. Each is
   * assembled at run time so the commit's secret scan does not read a key.
   */
  it.each([
    ['Linear API key', `lin_api_${'aB3'.repeat(14)}`],
    ['Linear OAuth token', `lin_oauth_${'0f9e'.repeat(16)}`],
    ['Notion integration token', `ntn_${'4'.repeat(11)}${'aB3'.repeat(11)}aB`],
    ['legacy Notion token', `secret_${'aB3x'.repeat(10)}aB3`],
    ['Atlassian API token', `ATATT3xFfGF0${'aB3_-'.repeat(36)}=1A2B3C4D`],
    ['AWS temporary key id', `ASIA${'IOSFODNN7EXAMPLQ'}`],
    [
      'Paddle live key',
      `pdl_live_apikey_01${'ab12'.repeat(8)}_${'Xy9'.repeat(8)}`,
    ],
    ['Paddle sandbox key', `pdl_sdbx_apikey_01${'ab12'.repeat(8)}`],
    ['OpenRouter key', `sk-or-v1-${'ab12'.repeat(16)}`],
  ])('redacts a whole %s', (_label, key) => {
    const out = redactSecretsInString(`export KEY ${key} and carry on`);
    expect(out).toEqual({
      text: 'export KEY [REDACTED] and carry on',
      wasRedacted: true,
    });
  });

  const AWS_SECRET = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join(
    '/'
  );
  it.each([
    [`aws_secret_access_key = ${AWS_SECRET}`, '[REDACTED]'],
    [`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`, '[REDACTED]'],
    [`"SecretAccessKey": "${AWS_SECRET}",`, '"[REDACTED]",'],
    [`aws_secret_access_key ${AWS_SECRET} end`, '[REDACTED] end'],
  ])('redacts an AWS secret access key in %j', (text, redacted) => {
    expect(redactSecretsInString(text).text).toBe(redacted);
  });

  it('redacts the key of a Sentry DSN and keeps the host', () => {
    const key = '0123456789abcdef'.repeat(2);
    expect(
      redactSecretsInString(`dsn https://${key}@o123.ingest.sentry.io/456 end`)
        .text
    ).toBe('dsn https://[REDACTED]@o123.ingest.sentry.io/456 end');
    // The legacy shape carries a secret after the key; both go.
    expect(
      redactSecretsInString(`https://${key}:${key}@sentry.example.com/7`).text
    ).toBe('https://[REDACTED]:[REDACTED]@sentry.example.com/7');
  });

  it('redacts a private key cut before its END line, raw and JSON-escaped', () => {
    const marker = ['PRIVATE', 'KEY'].join(' ');
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const raw = `-----BEGIN ${marker}-----\n${body}\n${body}`;
    for (const text of [
      `leaked:\n${raw}`,
      JSON.stringify({ private_key: raw }),
    ]) {
      const out = redactSecretsInString(text);
      expect(out.wasRedacted).toBe(true);
      expect(out.text).not.toContain(body.slice(0, 16));
    }
  });

  it.each([
    'Set aws_secret_access_key in your environment before deploying.',
    'Keep the secret_key and secret_access_key settings out of the repo.',
    'The secret_santa_list_for_the_whole_team_is_in_notion stays private.',
    'Read lin_api_key from the env; ntn_ tokens come from Notion.',
    'ASIA and AKIA are the two AWS key prefixes.',
    'ATATT is the Atlassian prefix, pdl_live_apikey_ is Paddle, sk-or-v1- is OpenRouter.',
    'Clone https://github.com/acme/repo or ssh://git@github.com/acme/repo.git today.',
    `Paste the -----BEGIN ${['PRIVATE', 'KEY'].join(' ')}----- block into the vault, not into Slack.`,
  ])('leaves %j alone', (text) => {
    expect(redactSecretsInString(text)).toEqual({ text, wasRedacted: false });
  });

  it('matches none of its own output (pii-posture relies on it)', () => {
    const once = redactSecretsInString('postgres://ledger:pw1234@db/x').text;
    expect(redactSecretsInString(once)).toEqual({
      text: once,
      wasRedacted: false,
    });
  });
});
