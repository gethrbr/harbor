import { PIIMaskingContext } from '../pii-masking.js';
import {
  attestNoThirdPartyText,
  maskEmbeddingInput,
  maskIdentifiers,
  maskPrompt,
  maskWith,
} from '../pii-posture.js';

/** One credential per shape the catalog claims to cover. */
const CREDENTIALS: ReadonlyArray<readonly [string, string, RegExp]> = [
  ['GitHub PAT', 'deploy blocked, use ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8 to pull', /ghp_[A-Za-z0-9]/],
  ['Anthropic key', 'the key is sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA for staging', /sk-ant-/],
  ['AWS access key', 'AWS creds AKIAIOSFODNN7EXAMPLE rotated today', /AKIA[0-9A-Z]{16}/],
  // Split so no token-shaped literal is in the source (GitHub push protection).
  ['Slack bot token', `slack bot token ${'xoxb'}-1234567890-ABCDEFGHIJKLMNOP is in 1password`, /xoxb-/],
  ['DSN password', 'postgres://app:sup3rs3cr3tpw@db.internal:5432/prod', /sup3rs3cr3tpw/],
  ['Bearer JWT', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijKLMNOP', /eyJhbGciOi/],
  ['env password', 'DATABASE_PASSWORD=hunter2hunter2hunter2 in the env file', /hunter2/],
  ['sk_live key', `payments ${'sk_live'}_AAAAAAAAAAAAAAAAAAAAAAAA is the prod key`, /sk_live_/],
  ...(
    [
      ['OpenAI space key', 'sk-proj-', 'Ab1_Cd2-'.repeat(6)],
      ['OpenAI service account key', 'sk-svcacct-', 'Ab1_Cd2-'.repeat(5)],
      ['Google API key', 'AIza', 'Ab1_Cd2-Ef3'.repeat(3) + 'Gh'],
      ['npm token', 'npm_', 'Ab1Cd2'.repeat(6)],
      ['Hugging Face token', 'hf_', 'Ab1Cd2'.repeat(6)],
      ['Slack app token', 'xapp-1-', 'A0ABCDEFGHI-1234567890123-' + 'ab12'.repeat(16)],
      ['PyPI token', 'pypi-AgE', 'Ab1_Cd2-'.repeat(8)],
    ] as const
  ).map(
    ([label, prefix, body]) =>
      [label, `the ${label} is ${prefix}${body} for staging`, new RegExp(body.slice(-8))] as const
  ),
];

function registeredContext(): PIIMaskingContext {
  const c = new PIIMaskingContext();
  c.registerPerson('u_1', 'Dana Kaplan', 'dana@acme.dev');
  return c;
}

describe('the text arm', () => {
  it.each(CREDENTIALS)('redacts a %s before the prompt leaves', (_label, raw, leak) => {
    expect(maskPrompt(maskWith(registeredContext()), raw)).not.toMatch(leak);
  });

  it.each(CREDENTIALS)('redacts a %s even when the call ATTESTS', (_label, raw, leak) => {
    const attested = attestNoThirdPartyText('classifies our own enum values');
    expect(maskPrompt(attested, raw)).not.toMatch(leak);
  });

  it.each(CREDENTIALS)('redacts a %s with an EMPTY masking context', (_label, raw, leak) => {
    expect(maskPrompt(maskWith(new PIIMaskingContext()), raw)).not.toMatch(leak);
  });
});

describe('the embedding arm', () => {
  it.each(CREDENTIALS)('redacts a %s before embedding', (_label, raw, leak) => {
    expect(maskEmbeddingInput(maskIdentifiers(), raw)).not.toMatch(leak);
  });

  it.each(CREDENTIALS)('redacts a %s when the embed call ATTESTS', (_label, raw, leak) => {
    const attested = attestNoThirdPartyText('atom ids only');
    expect(maskEmbeddingInput(attested, raw)).not.toMatch(leak);
  });
});

describe('the gate does not damage ordinary knowledge', () => {
  /**
   * The golden negative set, now carried through the credential gate as
   * well. Eight strings measured off the live graph, 0 of 8 personal, 8 of 8
   * operational knowledge. A credential pattern that starts eating them makes
   * the brain worse at security and networking - the topics where these strings
   * live - which is the failure a redactor is most likely to cause and least
   * likely to be blamed for.
   */
  const RUNBOOK = [
    'Set the resolver to 8.8.8.8 before failing over.',
    'Block 169.254.169.254 at the egress proxy.',
    'The metadata endpoint 169.254.169.254 must never be reachable.',
    'Bounces route to alerts@gethrbr.com via SES.',
    'Health checks hit 127.0.0.1 on the sidecar port.',
    'Use 192.168.1.1 as the gateway in the sample config.',
    'Escalate to support@gethrbr.com during business hours.',
    'TEST-NET addresses like 203.0.113.5 are safe in examples.',
  ];

  it.each(RUNBOOK)('leaves %j untouched on the text arm', (line) => {
    expect(maskPrompt(maskWith(new PIIMaskingContext()), line)).toBe(line);
  });

  it.each(RUNBOOK)('leaves %j untouched on the embedding arm', (line) => {
    expect(maskEmbeddingInput(maskIdentifiers(), line)).toBe(line);
  });

  it('does not mangle prose that merely discusses secrets', () => {
    const prose =
      'We rotate the deploy key quarterly and store every token in 1Password.';
    expect(maskPrompt(maskWith(new PIIMaskingContext()), prose)).toBe(prose);
  });
});

describe('the round trip still works around the gate', () => {
  it('unmasks the person while the credential stays gone', () => {
    const ctx = registeredContext();
    const pii = maskWith(ctx);
    const raw = 'Dana Kaplan rotated ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8 today';

    const masked = maskPrompt(pii, raw);
    expect(masked).not.toContain('Dana Kaplan');
    expect(masked).not.toMatch(/ghp_[A-Za-z0-9]/);

    const returned = ctx.unmaskText(masked);
    expect(returned).toContain('Dana Kaplan');
    expect(returned).toContain('[REDACTED]');
    expect(returned).not.toMatch(/ghp_[A-Za-z0-9]/);
  });

  /**
   * The gate runs in `maskText` AND at the posture layer, so under `mask` it
   * applies twice. That redundancy is only safe because it is idempotent -
   * otherwise a second pass could chew into `[REDACTED]` itself or into the
   * text beside it.
   */
  it('is idempotent, so the doubled application is harmless', () => {
    const pii = maskWith(registeredContext());
    for (const [, raw] of CREDENTIALS) {
      const once = maskPrompt(pii, raw);
      expect(maskPrompt(pii, once)).toBe(once);
    }
  });
});

describe('tool results reach the model through the same gate', () => {
  it('redacts a credential nested in a tool result object', () => {
    const ctx = registeredContext();
    const masked = ctx.maskObject({
      file: '.env.production',
      contents: 'DATABASE_PASSWORD=hunter2hunter2hunter2',
      author: { id: 'u_1', name: 'Dana Kaplan', email: 'dana@acme.dev' },
      lines: [
        'export GITHUB_TOKEN=ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
        'export REGION=us-east-1',
      ],
    }) as { contents: string; author: { name: string }; lines: string[] };

    expect(masked.contents).not.toMatch(/hunter2/);
    expect(masked.lines[0]).not.toMatch(/ghp_[A-Za-z0-9]/);
    expect(masked.lines[1]).toBe('export REGION=us-east-1');
    expect(masked.author.name).toBe('Person A');
  });
});
