import { PIIMaskingContext } from '../pii-masking.js';

describe('PIIMaskingContext', () => {
  // ===========================================================================
  // registerPerson
  // ===========================================================================
  describe('registerPerson', () => {
    it('should assign sequential pseudonyms starting at Person A', () => {
      const ctx = new PIIMaskingContext();
      const a = ctx.registerPerson('u1', 'Alice', 'alice@co.com');
      const b = ctx.registerPerson('u2', 'Bob', 'bob@co.com');

      expect(a.pseudonym).toBe('Person A');
      expect(a.maskedEmail).toBe('person_a@people.local');
      expect(b.pseudonym).toBe('Person B');
      expect(b.maskedEmail).toBe('person_b@people.local');
    });

    it('should be idempotent: same userId returns same identity', () => {
      const ctx = new PIIMaskingContext();
      const first = ctx.registerPerson('u1', 'Alice', 'alice@co.com');
      const second = ctx.registerPerson('u1', 'Alice Changed', 'new@co.com');

      expect(second).toBe(first);
      expect(second.pseudonym).toBe('Person A');
      expect(ctx.size).toBe(1);
    });

    it('should handle 26+ people (past Z -> AA)', () => {
      const ctx = new PIIMaskingContext();
      for (let i = 0; i < 26; i++) {
        ctx.registerPerson(`u${i}`, `Person${i}`, `p${i}@co.com`);
      }
      const person27 = ctx.registerPerson('u26', 'Person26', 'p26@co.com');
      expect(person27.pseudonym).toBe('Person AA');
      expect(person27.maskedEmail).toBe('person_aa@people.local');
    });

    it('should handle empty name and email', () => {
      const ctx = new PIIMaskingContext();
      const identity = ctx.registerPerson('u1', '', '');

      expect(identity.pseudonym).toBe('Person A');
      expect(identity.realName).toBe('');
      expect(identity.realEmail).toBe('');
    });
  });

  // ===========================================================================
  // maskText
  // ===========================================================================
  describe('maskText', () => {
    it('should replace a registered name with pseudonym', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Jane Smith', 'jane@co.com');

      expect(ctx.maskText('Task assigned to Jane Smith')).toBe(
        'Task assigned to Person A'
      );
    });

    it('should replace emails with masked emails', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Jane', 'jane@co.com');

      expect(ctx.maskText('Contact jane@co.com for details')).toBe(
        'Contact person_a@people.local for details'
      );
    });

    it('should be case-insensitive for names', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Jane Smith', 'jane@co.com');

      expect(ctx.maskText('JANE SMITH is the lead')).toBe(
        'Person A is the lead'
      );
    });

    it('should be case-insensitive for emails', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Jane', 'Jane@Co.com');

      expect(ctx.maskText('Send to JANE@CO.COM')).toBe(
        'Send to person_a@people.local'
      );
    });

    it('should not match partial names (word boundary)', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Dan', 'dan@co.com');

      expect(ctx.maskText('This is Dangerous')).toBe('This is Dangerous');
      expect(ctx.maskText('Dan is here')).toBe('Person A is here');
    });

    it('should replace longest names first to avoid partial matches', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'John', 'john@co.com');
      ctx.registerPerson('u2', 'John Smith', 'johns@co.com');

      const result = ctx.maskText('John Smith worked with John');
      expect(result).toBe('Person B worked with Person A');
    });

    it('should handle multiple people in same text', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');
      ctx.registerPerson('u2', 'Bob', 'bob@co.com');

      expect(ctx.maskText('Alice and Bob are collaborating')).toBe(
        'Person A and Person B are collaborating'
      );
    });

    it('should return unchanged text when no identities registered', () => {
      const ctx = new PIIMaskingContext();
      expect(ctx.maskText('Hello world')).toBe('Hello world');
    });

    it('should handle null/empty input', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      expect(ctx.maskText('')).toBe('');
    });
  });

  // ===========================================================================
  // maskObject
  // ===========================================================================
  describe('maskObject', () => {
    it('should auto-register from objects with {id, name, email}', () => {
      const ctx = new PIIMaskingContext();
      const result = ctx.maskObject({
        id: 'u1',
        name: 'Alice',
        email: 'alice@co.com',
        role: 'editor',
      }) as Record<string, unknown>;

      expect(result.name).toBe('Person A');
      expect(result.email).toBe('person_a@people.local');
      expect(result.id).toBe('u1'); // IDs preserved
      expect(result.role).toBe('editor');
      expect(ctx.size).toBe(1);
    });

    it('should auto-register from objects with {userId, name, email}', () => {
      const ctx = new PIIMaskingContext();
      const result = ctx.maskObject({
        userId: 'u1',
        name: 'Alice',
        email: 'alice@co.com',
      }) as Record<string, unknown>;

      expect(result.name).toBe('Person A');
      expect(result.userId).toBe('u1'); // ID preserved
    });

    it('should strip avatar fields', () => {
      const ctx = new PIIMaskingContext();
      const result = ctx.maskObject({
        id: 'u1',
        name: 'Alice',
        email: 'alice@co.com',
        avatar: 'https://example.com/avatar.jpg',
      }) as Record<string, unknown>;

      expect(result.avatar).toBeNull();
    });

    it('should recurse into nested objects', () => {
      const ctx = new PIIMaskingContext();
      const result = ctx.maskObject({
        task: {
          title: 'Review PR by Alice',
          assignee: {
            id: 'u1',
            name: 'Alice',
            email: 'alice@co.com',
          },
        },
      }) as Record<string, unknown>;

      const task = result.task as Record<string, unknown>;
      const assignee = task.assignee as Record<string, unknown>;
      expect(assignee.name).toBe('Person A');
      expect(assignee.email).toBe('person_a@people.local');
      expect(task.title).toBe('Review PR by Person A');
    });

    it('should recurse into arrays', () => {
      const ctx = new PIIMaskingContext();
      const result = ctx.maskObject({
        people: [
          { id: 'u1', name: 'Alice', email: 'alice@co.com' },
          { id: 'u2', name: 'Bob', email: 'bob@co.com' },
        ],
      }) as Record<string, unknown>;

      const people = result.people as Array<Record<string, unknown>>;
      expect(people[0].name).toBe('Person A');
      expect(people[1].name).toBe('Person B');
    });

    it('should preserve non-PII fields', () => {
      const ctx = new PIIMaskingContext();
      const result = ctx.maskObject({
        id: 'task1',
        title: 'Fix bug',
        priority: 3,
        completed: false,
        tags: ['urgent', 'frontend'],
      }) as Record<string, unknown>;

      expect(result.id).toBe('task1');
      expect(result.title).toBe('Fix bug');
      expect(result.priority).toBe(3);
      expect(result.completed).toBe(false);
    });

    it('should mask known PII field names directly', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      const result = ctx.maskObject({
        assigneeName: 'Alice',
        assigneeEmail: 'alice@co.com',
        assigneeId: 'u1',
      }) as Record<string, unknown>;

      expect(result.assigneeName).toBe('Person A');
      expect(result.assigneeEmail).toBe('person_a@people.local');
      expect(result.assigneeId).toBe('u1');
    });

    it('should mask names found in freeform text fields', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      const result = ctx.maskObject({
        description: 'Please review Alice\'s pull request',
      }) as Record<string, unknown>;

      expect(result.description).toBe('Please review Person A\'s pull request');
    });

    it('should handle null and undefined values', () => {
      const ctx = new PIIMaskingContext();
      expect(ctx.maskObject(null)).toBeNull();
      expect(ctx.maskObject(undefined)).toBeUndefined();
    });

    it('should handle primitive values', () => {
      const ctx = new PIIMaskingContext();
      expect(ctx.maskObject(42)).toBe(42);
      expect(ctx.maskObject(true)).toBe(true);
    });

    it('should not duplicate registrations when same person appears in multiple objects', () => {
      const ctx = new PIIMaskingContext();
      ctx.maskObject({
        assignee: { id: 'u1', name: 'Alice', email: 'alice@co.com' },
        reporter: { id: 'u1', name: 'Alice', email: 'alice@co.com' },
      });

      expect(ctx.size).toBe(1);
    });
  });

  // ===========================================================================
  // unmaskText
  // ===========================================================================
  describe('unmaskText', () => {
    it('should replace pseudonyms with real names', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      expect(ctx.unmaskText('Person A has 5 tasks')).toBe(
        'Alice has 5 tasks'
      );
    });

    it('should replace masked emails with real emails', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      expect(ctx.unmaskText('Contact person_a@people.local')).toBe(
        'Contact alice@co.com'
      );
    });

    it('should handle multiple pseudonyms', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');
      ctx.registerPerson('u2', 'Bob', 'bob@co.com');

      expect(
        ctx.unmaskText('Person A and Person B are collaborating')
      ).toBe('Alice and Bob are collaborating');
    });

    it('should not modify text with no pseudonyms', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      expect(ctx.unmaskText('No pseudonyms here')).toBe('No pseudonyms here');
    });

    it('should handle empty input', () => {
      const ctx = new PIIMaskingContext();
      expect(ctx.unmaskText('')).toBe('');
    });
  });

  // ===========================================================================
  // unmaskStreamToken + flushStreamBuffer
  // ===========================================================================
  describe('streaming unmask', () => {
    it('should pass through text that does not match any pseudonym', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      const result = ctx.unmaskStreamToken('Hello world');
      expect(result.output).toBe('Hello world');
      expect(result.buffered).toBe('');
    });

    it('should replace a complete pseudonym in a single token', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      const result = ctx.unmaskStreamToken('Person A has tasks');
      expect(result.output).toBe('Alice has tasks');
    });

    it('should buffer tokens that could be the start of a pseudonym', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      // "Person" is a prefix of "Person A"
      const r1 = ctx.unmaskStreamToken('Hello ');
      expect(r1.output).toBe('Hello ');

      const r2 = ctx.unmaskStreamToken('Person');
      expect(r2.buffered.length).toBeGreaterThan(0);

      const r3 = ctx.unmaskStreamToken(' A');
      expect(r3.output).toContain('Alice');
    });

    it('should flush non-matching buffer when pseudonym is ruled out', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      const r1 = ctx.unmaskStreamToken('Person');
      // Buffered, waiting to see if it completes to "Person A"

      const r2 = ctx.unmaskStreamToken('al');
      expect(r1.output + r2.output).toBe('Personal');
    });

    it('should flush remaining buffer at stream end', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      ctx.unmaskStreamToken('Per');
      const remaining = ctx.flushStreamBuffer();
      expect(remaining).toBe('Per');
    });

    it('should handle empty flush when no buffer', () => {
      const ctx = new PIIMaskingContext();
      expect(ctx.flushStreamBuffer()).toBe('');
    });

    it('should assemble a full sentence across multiple tokens', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');
      ctx.registerPerson('u2', 'Bob', 'bob@co.com');

      const tokens = ['Per', 'son ', 'A', ' and ', 'Per', 'son B', ' are done.'];
      let output = '';
      for (const token of tokens) {
        const { output: flushed } = ctx.unmaskStreamToken(token);
        output += flushed;
      }
      output += ctx.flushStreamBuffer();

      expect(output).toBe('Alice and Bob are done.');
    });
  });

  // ===========================================================================
  // getIdentityByUserId
  // ===========================================================================
  describe('getIdentityByUserId', () => {
    it('should return identity for registered user', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice', 'alice@co.com');

      const identity = ctx.getIdentityByUserId('u1');
      expect(identity).toBeDefined();
      expect(identity!.pseudonym).toBe('Person A');
    });

    it('should return undefined for unregistered user', () => {
      const ctx = new PIIMaskingContext();
      expect(ctx.getIdentityByUserId('unknown')).toBeUndefined();
    });
  });

  // ===========================================================================
  // Round-trip (mask -> unmask)
  // ===========================================================================
  describe('round-trip', () => {
    it('should restore original text after mask -> unmask', () => {
      const ctx = new PIIMaskingContext();
      ctx.registerPerson('u1', 'Alice Smith', 'alice@co.com');
      ctx.registerPerson('u2', 'Bob Jones', 'bob@co.com');

      const original = 'Alice Smith assigned a task to Bob Jones (bob@co.com)';
      const masked = ctx.maskText(original);
      const unmasked = ctx.unmaskText(masked);

      expect(unmasked).toBe(original);
    });

    it('should restore object text through maskObject -> unmaskText', () => {
      const ctx = new PIIMaskingContext();
      const obj = {
        summary: 'Task completed by Jane Doe. Contact jane@example.com for details.',
        assignee: { id: 'u1', name: 'Jane Doe', email: 'jane@example.com' },
      };

      const masked = ctx.maskObject(obj) as Record<string, unknown>;
      const maskedSummary = masked.summary as string;

      expect(maskedSummary).not.toContain('Jane Doe');
      expect(maskedSummary).not.toContain('jane@example.com');

      const unmasked = ctx.unmaskText(maskedSummary);
      expect(unmasked).toContain('Jane Doe');
      expect(unmasked).toContain('jane@example.com');
    });
  });
});

describe('third-party (unregistered) masking', () => {
  it('masks a client address even with NO people registered', () => {
    const ctx = new PIIMaskingContext();
    const masked = ctx.maskText('Escalated by jane.doe@client.com last week.');

    expect(masked).not.toContain('jane.doe@client.com');
    expect(masked).toContain('client_a@external.local');
    expect(ctx.unmaskText(masked)).toBe('Escalated by jane.doe@client.com last week.');
  });

  it('keeps registered people and clients in separate vocabularies', () => {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson('u1', 'Jane Doe', 'jane@acme.com');
    const masked = ctx.maskText('Jane Doe (jane@acme.com) emailed bob@client.com.');

    expect(masked).toContain('Person A');
    expect(masked).toContain('person_a@people.local');
    expect(masked).toContain('client_a@external.local');
    expect(masked).not.toContain('bob@client.com');
  });

  /**
   * If the third-party pass ran over the people pass's output, it would see
   * `person_a@people.local` as an ordinary personal address and re-mask it, and
   * `unmaskText`'s people pass would have nothing left to find.
   */
  it('does not re-mask the people pass’s own output', () => {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson('u1', 'Jane Doe', 'jane@acme.com');
    const masked = ctx.maskText('Contact jane@acme.com about it.');

    expect(masked).toContain('person_a@people.local');
    expect(masked).not.toContain('external.local');
    expect(ctx.unmaskText(masked)).toContain('jane@acme.com');
  });

  it('gives the same client the same token within one context', () => {
    const ctx = new PIIMaskingContext();
    const masked = ctx.maskText('a@client.com wrote, then a@client.com replied.');
    expect(masked.match(/client_a@external\.local/g)).toHaveLength(2);
  });

  it('enumerates distinct clients so the model can still tell them apart', () => {
    const ctx = new PIIMaskingContext();
    const masked = ctx.maskText('a@client.com and b@vendor.com disagreed.');
    expect(masked).toContain('client_a@external.local');
    expect(masked).toContain('client_b@external.local');
  });

  it('masks routable IPs and phone numbers with shaped tokens', () => {
    const ctx = new PIIMaskingContext();
    const masked = ctx.maskText('Client at 52.94.236.248, callback 415-555-0142.');
    expect(masked).toContain('<ip_a>');
    expect(masked).toContain('<phone_b>'); // b: minted in document order
    expect(ctx.unmaskText(masked)).toBe('Client at 52.94.236.248, callback 415-555-0142.');
  });

  /** The golden negatives, through the full context rather than the detector. */
  it('leaves knowledge-bearing infrastructure intact', () => {
    const ctx = new PIIMaskingContext();
    const runbook = 'Resolver 8.8.8.8, metadata 169.254.169.254, page alerts@gethrbr.com.';
    expect(ctx.maskText(runbook)).toBe(runbook);
  });

  it('buffers a client token split across stream frames', () => {
    const ctx = new PIIMaskingContext();
    ctx.maskText('ping jane.doe@client.com');

    const first = ctx.unmaskStreamToken('mail client_a@ext');
    expect(first.output).not.toContain('client_a@ext');
    const second = ctx.unmaskStreamToken('ernal.local now');
    const whole = first.output + second.output + ctx.flushStreamBuffer();
    expect(whole).toContain('jane.doe@client.com');
  });
});

/**
 * Aliases: a second, third, fourth surface form for one person.
 *
 * A separate method, not a second `registerPerson` call: `registerPerson` is
 * idempotent by userId, so a second call returns the existing identity and
 * drops the name.
 */
describe('PIIMaskingContext.registerAlias', () => {
  const ID = 'u_1';
  const NAME = 'Daniel Kaplan';

  function ctxWithAlias(alias: string): PIIMaskingContext {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson(ID, NAME, 'daniel@acme.dev');
    ctx.registerAlias(ID, alias);
    return ctx;
  }

  it('masks the alias to the SAME pseudonym as the canonical name', () => {
    const ctx = ctxWithAlias('dank');
    expect(ctx.maskText('dank and Daniel Kaplan')).toBe('Person A and Person A');
  });

  it('does not mint a second identity for the alias', () => {
    const ctx = ctxWithAlias('dank');
    expect(ctx.size).toBe(1);
  });

  it('unmasks to the CANONICAL name, not the form it replaced', () => {
    // A round trip canonicalises. Registering a second pseudonym to
    // preserve `dank` would show the model two people.
    const ctx = ctxWithAlias('dank');
    expect(ctx.unmaskText(ctx.maskText('ask dank'))).toBe('ask Daniel Kaplan');
  });

  it('registers an @-bearing alias as an email, so no word boundary is needed', () => {
    const ctx = ctxWithAlias('d.kaplan@contractor.example');
    expect(ctx.maskText('cc <d.kaplan@contractor.example>')).toBe(
      'cc <person_a@people.local>'
    );
  });

  it('refuses an alias for an unregistered person', () => {
    const ctx = new PIIMaskingContext();
    expect(ctx.registerAlias('nobody', 'ghost')).toBe(false);
  });

  it('refuses a name alias shorter than three characters', () => {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson(ID, NAME, '');
    expect(ctx.registerAlias(ID, 'jo')).toBe(false);
    // ...and the corpus is left alone, which is the point of the floor.
    expect(ctx.maskText('jo is a common fragment')).toBe('jo is a common fragment');
  });

  it('refuses an alias that collides with the pseudonym vocabulary', () => {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson(ID, NAME, '');
    ctx.registerPerson('u_2', 'Omer Katz', '');
    expect(ctx.registerAlias(ID, 'Person B')).toBe(false);
    expect(ctx.registerAlias(ID, 'person_b@people.local')).toBe(false);
  });

  it('refuses to re-point a form that already names a different person', () => {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson(ID, NAME, '');
    ctx.registerPerson('u_2', 'Omer Katz', '');
    expect(ctx.registerAlias(ID, 'Omer Katz')).toBe(false);
    expect(ctx.maskText('Omer Katz')).toBe('Person B');
  });

  it('is idempotent for the same person', () => {
    const ctx = ctxWithAlias('dank');
    expect(ctx.registerAlias(ID, 'dank')).toBe(true);
    expect(ctx.maskText('dank')).toBe('Person A');
  });

  it('prefers the LONGEST surface form when two overlap', () => {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson(ID, 'Ann', '');
    ctx.registerPerson('u_2', 'Ann Lee', '');
    // Leftmost-first alternation would claim `Ann` out of `Ann Lee` and strand
    // ` Lee`; sorting the alternation longest-first is what prevents it.
    expect(ctx.maskText('Ann Lee met Ann')).toBe('Person B met Person A');
  });

  it('keeps masking after a registration that follows the first mask', () => {
    // The compiled-set cache is the only reason this could fail, and it would
    // fail silently: a person registered and then not masked.
    const ctx = new PIIMaskingContext();
    ctx.registerPerson(ID, NAME, '');
    expect(ctx.maskText(NAME)).toBe('Person A');
    ctx.registerAlias(ID, 'dank');
    expect(ctx.maskText('dank')).toBe('Person A');
    ctx.registerPerson('u_2', 'Omer Katz', '');
    expect(ctx.maskText('Omer Katz')).toBe('Person B');
  });
});

describe('name masking does not corrupt code, paths or ordinary prose', () => {
  /** People whose names are ordinary words, which is the whole problem. */
  function wordNamedPeople(): PIIMaskingContext {
    const ctx = new PIIMaskingContext();
    ctx.registerPerson('u1', 'Dana Kaplan', 'dana@acme.test');
    ctx.registerAlias('u1', 'danak');
    ctx.registerPerson('u2', 'Will', 'will@acme.test');
    ctx.registerPerson('u3', 'Max', 'max@acme.test');
    ctx.registerPerson('u4', 'Mark', 'mark@acme.test');
    ctx.registerPerson('u5', 'Grace', 'grace@acme.test');
    return ctx;
  }

  it.each([
    // A citation and its link. Production served `pr: Person A/harbor#1` with a
    // dead URL, while the server's own instructions tell agents to follow it.
    'https://github.com/danak/server/pull/1',
    'gh pr diff 1 --repo danak/server',
    'pr: danak/harbor#1',
    // Code. A person called Max made `Math.max` unreadable in every rule.
    'Clamp with Math.max(0, n)',
    'pool: { max: 10 } and SELECT max(created_at)',
    'MAX_RETRIES is 3 and max_attempts is 5',
    // A flag and a path.
    'use the --mark flag',
    'packages/mark/src/index.ts',
    // Prose whose meaning dies with the word.
    'The migration will fail if the column is not nullable',
    'a 30s grace period',
  ])('leaves %s untouched', (text) => {
    expect(wordNamedPeople().maskText(text)).toBe(text);
  });

  it.each([
    ['Ask Dana Kaplan before touching invoices', 'Dana Kaplan'],
    // A name at the end of a sentence, and before a colon. A symmetric
    // punctuation guard would stop masking both, which is a disclosure.
    ['Ask Dana Kaplan. She knows.', 'Dana Kaplan'],
    ['Dana Kaplan: ship it', 'Dana Kaplan'],
    // A mention. `@` is deliberately not a code-context character.
    ['ping @danak about the outage', 'danak'],
    ['danak owns the deploy', 'danak'],
    ['email dana@acme.test for access', 'dana@acme.test'],
    // An ordinary word IS still masked in its capitalised spelling.
    ['Will owns the release train', 'Will'],
    ['Escalate to Grace on call', 'Grace'],
    ['Mark reviews every migration', 'Mark'],
    ['Max approved the budget', 'Max'],
  ])('still masks %s', (text, secret) => {
    expect(wordNamedPeople().maskText(text)).not.toContain(secret);
  });

  it('keeps the round trip intact for a common-word name', () => {
    const ctx = wordNamedPeople();
    const masked = ctx.maskText('Will owns the release train');
    expect(masked).toBe('Person B owns the release train');
    expect(ctx.unmaskText(masked)).toBe('Will owns the release train');
  });
});
