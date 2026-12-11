import {
  detectPersonalIdentifiers,
  type PersonalIdentifierKind,
} from './pii-detect.js';
import { redactSecretsInString } from './secret-patterns.js';

/**
 * PII Masking Context
 *
 * Per-request class that maintains a bidirectional mapping between real PII
 * (names, emails) and pseudonyms (Person A, person_a@people.local).
 *
 * Flow: mask before LLM → LLM reasons on pseudonyms → unmask before user sees response.
 * User IDs are never masked - the LLM needs them for tool call arguments.
 */

// ============================================================================
// Types
// ============================================================================

export interface PersonIdentity {
  userId: string;
  realName: string;
  realEmail: string;
  pseudonym: string;
  maskedEmail: string;
}

/**
 * Shortest name alias that may be registered. Three is the point where a
 * handle stops being ambiguous with ordinary words and initials: `jo`, `al`
 * and `ed` are all real handles and common fragments, and masking them turns
 * every occurrence in the corpus into a pseudonym.
 */
const MIN_NAME_ALIAS_LENGTH = 3;

/**
 * Single-word forms that are ordinary English or ordinary code long before they
 * are anybody's name. Registered forms match case-insensitively on word boundaries,
 * so a person called Max or Will would otherwise rewrite `Math.max(0, n)`.
 *
 * A listed form is not dropped, since a person called Will is who the egress
 * rule protects. It masks only in its capitalised spelling: `Will` is a person
 * and `will` is a verb. Grouped by why each word is here.
 */
const COMMON_WORD_SURFACE_FORMS: ReadonlySet<string> = new Set([
  // Ordinary English that is also a common given name or handle.
  'will', 'max', 'mark', 'may', 'grace', 'bill', 'chase', 'art', 'rich', 'guy',
  'bar', 'hope', 'joy', 'faith', 'rose', 'dawn', 'summer', 'winter', 'april',
  'june', 'august', 'sky', 'star', 'storm', 'river', 'rain', 'snow', 'forest',
  'wood', 'stone', 'field', 'green', 'gray', 'grey', 'brown', 'white', 'black',
  'king', 'prince', 'duke', 'earl', 'major', 'noble', 'royal', 'justice',
  'honor', 'mercy', 'patience', 'peace', 'unity', 'trace', 'true', 'swift',
  'bright', 'cash', 'chance', 'charity', 'destiny', 'harmony', 'journey',
  'melody', 'miracle', 'ocean', 'olive', 'pearl', 'ruby', 'jade', 'amber',
  'angel', 'dove', 'fox', 'wolf', 'tiger', 'lion', 'robin', 'wren', 'lark',
  'sage', 'pine', 'reed', 'brook', 'lake', 'shore', 'sand', 'moss', 'holt',
  'glen', 'heath', 'lane', 'park', 'hill', 'hall', 'house', 'land', 'north',
  'west', 'young', 'old', 'love', 'day', 'price', 'page', 'banks', 'frost',
  'pepper', 'salt', 'moon', 'sunny', 'scout', 'sailor', 'victor', 'earnest',
  // Words that carry a rule's meaning. Masking one of these does not merely
  // read oddly, it reverses or voids the sentence.
  'not', 'never', 'always', 'must', 'should', 'can', 'could', 'would', 'shall',
  'if', 'then', 'else', 'when', 'while', 'until', 'unless', 'before', 'after',
  'first', 'last', 'next', 'prev', 'only', 'every', 'each', 'any', 'all',
  'none', 'some', 'both', 'more', 'less', 'most', 'least', 'same', 'other',
  // Identifiers that appear in almost every code fence and path we serve.
  'min', 'sum', 'count', 'index', 'key', 'value', 'name', 'type', 'mode',
  'size', 'time', 'date', 'line', 'item', 'list', 'map', 'set', 'get', 'add',
  'put', 'run', 'new', 'test', 'main', 'base', 'core', 'data', 'file', 'path',
  'host', 'port', 'user', 'role', 'sort', 'find', 'push', 'pop', 'head',
  'tail', 'log', 'err', 'res', 'req', 'ctx', 'env', 'dev', 'prod', 'api',
  'job', 'row', 'col', 'src', 'lib', 'app', 'web', 'net', 'raw', 'ref',
  'len', 'buf', 'tmp', 'out', 'end', 'top', 'low', 'high',
]);

/**
 * A character immediately before a match that means the match is part of a
 * path, a URL, a flag or a dotted identifier rather than a person's name.
 *
 * `@` is deliberately absent: `@danak` in a Slack quote is a mention and
 * must still mask. Addresses are claimed by the email pass, which runs first.
 */
const CODE_CONTEXT_BEFORE: ReadonlySet<string> = new Set([
  '/',
  '.',
  '_',
  '-',
  '=',
]);

/**
 * A character immediately after a match with the same meaning.
 *
 * `.`, `:` and `,` are deliberately absent. `Ask Dana. She knows` and
 * `Dana: ship it` are prose, and a symmetric rule would stop masking a
 * person's name at the end of a sentence. The code spellings that end in `:`
 * (`{ max: 10 }`) are ordinary words and are already held by
 * {@link COMMON_WORD_SURFACE_FORMS}.
 */
const CODE_CONTEXT_AFTER: ReadonlySet<string> = new Set(['/', '_', '=', '(']);

// Fields whose values are person names
const NAME_FIELDS = new Set([
  'name',
  'userName',
  'assigneeName',
  'reporterName',
  'changedByName',
  'sender',
  'authorName',
  'creatorName',
  // Integration tool field names (Slack, GitHub, etc.)
  'realName',
  'displayName',
  'fullName',
  'firstName',
  'lastName',
  'senderName',
  'recipientName',
  // Flat string name field used by activity payloads
  'user',
]);

// Fields whose values are emails
const EMAIL_FIELDS = new Set([
  'email',
  'userEmail',
  'assigneeEmail',
  'reporterEmail',
  // Integration tool field names
  'senderEmail',
  'recipientEmail',
]);

// Fields to strip entirely (LLM doesn't need them)
const STRIP_FIELDS = new Set(['avatar', 'avatarUrl', 'imageUrl', 'profileImage', 'photo', 'thumbnailUrl']);

// Fields that are user/person IDs - never mask these
const ID_FIELDS = new Set([
  'id',
  'userId',
  'assigneeId',
  'reporterId',
  'createdById',
  'updatedById',
  'changedById',
]);

// ============================================================================
// Pseudonym Generation
// ============================================================================

function indexToPseudonymLetter(index: number): string {
  // 0 -> A, 1 -> B, ... 25 -> Z, 26 -> AA, 27 -> AB, etc.
  let result = '';
  let n = index;
  do {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return result;
}

function escapeRegexStr(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A set of surface forms compiled into ONE regex, plus the lookup that turns
 * each match back into its replacement.
 *
 * Alternatives are sorted LONGEST-FIRST. JS alternation is leftmost-first,
 * not longest-match, so `(?:ann|ann lee)` would claim `Ann` out of `Ann Lee`
 * and leave ` Lee` stranded next to a pseudonym. The sort is what makes this
 * equivalent to the longest-first sequential passes it replaces.
 */
interface CompiledForms {
  regex: RegExp;
  replacements: Map<string, string>;
  /**
   * Whether {@link applyCompiled} applies the context guards. True for the
   * MASK side's name forms, which match bare words in free prose and therefore
   * collide with code and ordinary English. False everywhere else: addresses
   * carry their own shape, and the UNMASK side's forms are pseudonyms this
   * process minted, which cannot collide with anything.
   */
  guarded: boolean;
}

function compileSurfaceForms(
  replacements: Map<string, string>,
  wordBoundary: boolean,
  guarded = false
): CompiledForms | null {
  if (replacements.size === 0) return null;
  const alternatives = [...replacements.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegexStr)
    .join('|');
  const body = `(?:${alternatives})`;
  return {
    regex: new RegExp(wordBoundary ? `\\b${body}\\b` : body, 'gi'),
    replacements,
    guarded,
  };
}

/**
 * Apply a compiled set in a single pass.
 *
 * One pass is faster than one `String.replace` per registered person, and safer:
 * sequential passes run over the output of earlier ones, so a person whose real
 * name contained a second person's pseudonym could be rewritten twice. One
 * pass cannot re-enter its own output.
 */
function applyCompiled(text: string, compiled: CompiledForms | null): string {
  if (!compiled) return text;
  // A cached global regex carries `lastIndex`; `replace` resets it, but reading
  // it back to 0 first makes that independent of who touched it last.
  compiled.regex.lastIndex = 0;
  return text.replace(compiled.regex, (match: string, ...rest: unknown[]) => {
    const replacement = compiled.replacements.get(match.toLowerCase());
    if (replacement === undefined) return match;
    if (!compiled.guarded) return replacement;

    // `String.replace` passes (match, ...captureGroups, offset, whole). The
    // compiled body is one non-capturing group today, and reading the offset
    // from the END survives anyone adding a capture group later.
    const offset = rest[rest.length - 2];
    if (typeof offset !== 'number') return replacement;

    const before = offset > 0 ? text[offset - 1] : '';
    const after = text[offset + match.length] ?? '';
    if (CODE_CONTEXT_BEFORE.has(before) || CODE_CONTEXT_AFTER.has(after)) {
      return match;
    }

    // An ordinary word masks only where it is spelled like a name.
    const head = match[0] ?? '';
    if (
      COMMON_WORD_SURFACE_FORMS.has(match.toLowerCase()) &&
      head !== head.toUpperCase()
    ) {
      return match;
    }

    return replacement;
  });
}

/**
 * A plain `{}` / `Object.create(null)` record, as opposed to a Date, Map, Set,
 * Buffer or class instance.
 *
 * The walkers below rebuild objects key by key. That is right for a JSON
 * tree and WRONG for anything with identity or behaviour: rebuilding a `Date`
 * yields `{}`, because its value lives in an internal slot and not in an own
 * enumerable property. Nothing would throw and nothing would look masked - the
 * field would simply become an empty object somewhere downstream. Non-plain
 * values are therefore passed through untouched, which is also honest: there is
 * no text in them to mask.
 */
function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// ============================================================================
// PIIMaskingContext
// ============================================================================

export class PIIMaskingContext {
  /** userId -> PersonIdentity */
  private identities = new Map<string, PersonIdentity>();

  /** lowercased real name -> userId (for maskText lookups) */
  private nameIndex = new Map<string, string>();

  /** lowercased real email -> userId */
  private emailIndex = new Map<string, string>();

  /** lowercased pseudonym -> userId (for unmaskText) */
  private pseudonymIndex = new Map<string, string>();

  /** lowercased masked email -> userId (for unmaskText) */
  private maskedEmailIndex = new Map<string, string>();

  /** Counter for sequential pseudonym generation */
  private nextIndex = 0;

  /**
   * Third-party identifiers: a client's email, a customer's IP, a phone number.
   *
   * The maps above are keyed on `userId`, which only exists for people
   * Harbor knows, so `registerPerson` is never called for a client. `pii-detect` finds
   * these in free text; these two maps give them the same stable, reversible
   * treatment people get.
   *
   * real value (lowercased) -> token, and the inverse for unmasking.
   */
  private thirdPartyTokens = new Map<string, string>();
  private thirdPartyReal = new Map<string, string>();
  private nextThirdPartyIndex = 0;

  /** Longest pseudonym length (for stream buffer prefix checks) */
  private maxPseudonymLength = 0;

  /**
   * Compiled surface-form sets, rebuilt lazily after any registration.
   *
   * Every path that mutates `nameIndex`, `emailIndex`, `pseudonymIndex` or
   * `maskedEmailIndex` must call {@link invalidateCompiled}. A stale cache here
   * is a person registered but not masked, which is exactly the failure this
   * whole module exists to prevent and which no type will catch.
   */
  private compiledNames?: CompiledForms | null;
  private compiledEmails?: CompiledForms | null;
  private compiledPseudonyms?: CompiledForms | null;
  private compiledMaskedEmails?: CompiledForms | null;

  private invalidateCompiled(): void {
    this.compiledNames = undefined;
    this.compiledEmails = undefined;
    this.compiledPseudonyms = undefined;
    this.compiledMaskedEmails = undefined;
  }

  /** Buffer for streaming unmask */
  private streamBuffer = '';

  // --------------------------------------------------------------------------
  // Registration
  // --------------------------------------------------------------------------

  /**
   * Register a person for masking. Idempotent - if the userId is already
   * registered, returns the existing identity without changing it.
   */
  registerPerson(userId: string, name: string, email: string): PersonIdentity {
    const existing = this.identities.get(userId);
    if (existing) return existing;

    const letter = indexToPseudonymLetter(this.nextIndex);
    const pseudonym = `Person ${letter}`;
    const maskedEmail = `person_${letter.toLowerCase()}@people.local`;

    const identity: PersonIdentity = {
      userId,
      realName: name || '',
      realEmail: email || '',
      pseudonym,
      maskedEmail,
    };

    this.identities.set(userId, identity);

    if (name) {
      this.nameIndex.set(name.toLowerCase(), userId);
    }
    if (email) {
      this.emailIndex.set(email.toLowerCase(), userId);
    }
    this.pseudonymIndex.set(pseudonym.toLowerCase(), userId);
    this.maskedEmailIndex.set(maskedEmail.toLowerCase(), userId);

    if (pseudonym.length > this.maxPseudonymLength) {
      this.maxPseudonymLength = pseudonym.length;
    }

    this.nextIndex++;
    this.invalidateCompiled();
    return identity;
  }

  /**
   * Register another surface form for a registered person: a Slack display name,
   * a GitHub handle, a second work address. `registerPerson` is idempotent by
   * userId, so it cannot add these; this adds keys without minting a second
   * pseudonym, which would show the model one person as two.
   *
   * One-way: an alias masks to the person's pseudonym and unmasks to their
   * canonical name. Callers that cannot accept that pass handles=false when
   * they register people. Returns false when the alias was rejected.
   */
  registerAlias(userId: string, surfaceForm: string): boolean {
    const identity = this.identities.get(userId);
    if (!identity) return false;

    const alias = surfaceForm.trim();
    const lower = alias.toLowerCase();
    if (!lower) return false;

    // Never let an alias collide with the pseudonym vocabulary. An alias
    // that reads `Person A` would mask into a token that unmasks to somebody
    // else, silently attributing one person's words to another.
    if (this.pseudonymIndex.has(lower) || this.maskedEmailIndex.has(lower)) {
      return false;
    }

    const isEmail = lower.includes('@');
    const index = isEmail ? this.emailIndex : this.nameIndex;

    // First registration wins. Re-pointing a form that already names someone
    // would mask two different people to one pseudonym.
    const claimedBy = index.get(lower);
    if (claimedBy !== undefined) return claimedBy === userId;

    // Name aliases are matched on word boundaries anywhere in free text, so
    // a short one is a text-corrupting wildcard: a GitHub handle `jo` would
    // rewrite every `jo` in the corpus to a pseudonym. Emails carry their own
    // shape and need no floor.
    if (!isEmail && alias.length < MIN_NAME_ALIAS_LENGTH) return false;

    index.set(lower, userId);
    this.invalidateCompiled();
    return true;
  }

  /**
   * Look up a registered identity by userId.
   */
  getIdentityByUserId(userId: string): PersonIdentity | undefined {
    return this.identities.get(userId);
  }

  /**
   * Get the total number of registered people.
   */
  get size(): number {
    return this.identities.size;
  }

  // --------------------------------------------------------------------------
  // Masking
  // --------------------------------------------------------------------------

  /**
   * Mint (or reuse) a stable token for a third-party identifier.
   *
   * Shaped like the thing it replaces - an email still looks like an email - so
   * the model keeps parsing the sentence, and enumerated so it can still tell
   * two different clients apart across a thread. A `[REDACTED]` hole would
   * destroy both properties; that is what scored 0/8 in the first measurement.
   */
  private tokenForThirdParty(value: string, kind: PersonalIdentifierKind): string {
    const key = value.toLowerCase();
    const existing = this.thirdPartyTokens.get(key);
    if (existing) return existing;

    const letter = indexToPseudonymLetter(this.nextThirdPartyIndex).toLowerCase();
    this.nextThirdPartyIndex += 1;
    const token =
      kind === 'email'
        ? `client_${letter}@external.local`
        : `<${kind === 'ipv4' ? 'ip' : kind}_${letter}>`;

    this.thirdPartyTokens.set(key, token);
    this.thirdPartyReal.set(token.toLowerCase(), value);
    this.maxPseudonymLength = Math.max(this.maxPseudonymLength, token.length);
    return token;
  }

  /**
   * Replace detected third-party identifiers with stable tokens.
   * Right-to-left so the detector's offsets stay valid as the string shrinks.
   */
  private maskThirdParty(text: string): string {
    const found = detectPersonalIdentifiers(text);
    if (found.length === 0) return text;

    // Mint FORWARD so `client_a` is the first identifier a reader meets, the
    // way `Person A` is. Rewriting is still right-to-left below, because that
    // is what keeps the detector's offsets valid as the string changes length;
    // doing both in one backward pass lettered them in reverse.
    for (const f of found) {
      const k = f.value.toLowerCase();
      if (this.maskedEmailIndex.has(k) || this.thirdPartyReal.has(k)) continue;
      this.tokenForThirdParty(f.value, f.kind);
    }

    let out = text;
    for (let i = found.length - 1; i >= 0; i -= 1) {
      const f = found[i];
      // Never re-mask our OWN output. The people pass runs first and emits
      // `person_a@people.local`, which is a perfectly good-looking personal
      // address to the detector; masking it again to `client_a@external.local`
      // buries the people token one layer down, and `unmaskText`'s people pass
      // then finds nothing to restore. The two vocabularies must stay disjoint.
      const key = f.value.toLowerCase();
      if (this.maskedEmailIndex.has(key) || this.thirdPartyReal.has(key)) continue;
      const token = this.tokenForThirdParty(f.value, f.kind);
      out = out.slice(0, f.index) + token + out.slice(f.index + f.value.length);
    }
    return out;
  }

  /**
   * Replace all registered real names and emails in a text string with pseudonyms.
   * Uses word-boundary matching and sorts longest-first to avoid partial matches.
   *
   * Runs the PEOPLE pass first, then the third-party pass. Order matters: a
   * person's address must resolve to their own stable pseudonym rather than
   * being swept up as an anonymous `client_a@`, so that the relationship
   * survives into the prompt.
   */
  maskText(text: string): string {
    if (!text) return text;
    // The secret gate is last and unconditional: a deploy key is not a person, so
    // it does not depend on anyone being registered. It runs after the people pass
    // so nothing changes the string once it is cleared; the other order would let
    // the email pattern match `REDACTED@host` and leave a stray bracket.
    return redactSecretsInString(this.maskPeople(text)).text;
  }

  /**
   * The people pass: registered people first, then anonymous third parties.
   * Split out of {@link maskText} so the secret gate cannot be bypassed by an
   * early return when no one is registered.
   */
  private maskPeople(text: string): string {
    if (this.identities.size === 0) return this.maskThirdParty(text);

    // Replace emails FIRST (before names) to prevent name matches inside emails
    // e.g., "jane" in "jane@co.com" would incorrectly match as a name
    let result = applyCompiled(text, this.emailForms());
    result = applyCompiled(result, this.nameForms());

    // Whatever the people pass did not claim is a third party.
    return this.maskThirdParty(result);
  }

  /**
   * Every registered email surface form - canonical and alias alike - mapped to
   * its owner's masked address.
   *
   * Built from the index keys, not from `identity.realEmail`: the keys are the
   * forms that actually appear in text, and a person may have several.
   */
  private emailForms(): CompiledForms | null {
    if (this.compiledEmails === undefined) {
      const forms = new Map<string, string>();
      for (const [surface, userId] of this.emailIndex) {
        const identity = this.identities.get(userId);
        if (!identity || !surface) continue;
        forms.set(surface, identity.maskedEmail);
      }
      // No word boundary: an address is already delimited by its own shape, and
      // `\b` would refuse to fire next to the punctuation addresses sit beside.
      this.compiledEmails = compileSurfaceForms(forms, false);
    }
    return this.compiledEmails;
  }

  /** Every registered name surface form, mapped to its owner's pseudonym. */
  private nameForms(): CompiledForms | null {
    if (this.compiledNames === undefined) {
      const forms = new Map<string, string>();
      for (const [surface, userId] of this.nameIndex) {
        const identity = this.identities.get(userId);
        if (!identity || !surface) continue;
        forms.set(surface, identity.pseudonym);
      }
      // `guarded` is TRUE here and nowhere else on the mask side: this is the
      // only set whose entries are bare words in free prose.
      this.compiledNames = compileSurfaceForms(forms, true, true);
    }
    return this.compiledNames;
  }

  /**
   * Recursively walk an object, auto-registering people from {id/userId, name, email}
   * shapes, masking known PII fields, stripping avatars, and applying maskText to
   * freeform string values.
   *
   * Uses a two-pass approach:
   * 1. Walk the entire tree to auto-register all people (so names in freeform text
   *    can be masked even if the person object appears later in the structure)
   * 2. Walk again to apply masking
   */
  maskObject(obj: unknown): unknown {
    // Pass 1: discover and register all people in the tree
    this.autoRegisterDeep(obj);
    // Pass 2: apply masking
    return this.applyMasking(obj);
  }

  /**
   * Pass 1: Recursively walk to auto-register all person-shaped objects.
   */
  private autoRegisterDeep(obj: unknown): void {
    if (obj === null || obj === undefined || typeof obj !== 'object') return;

    if (Array.isArray(obj)) {
      for (const item of obj) {
        this.autoRegisterDeep(item);
      }
      return;
    }

    const record = obj as Record<string, unknown>;
    this.tryAutoRegister(record);

    for (const value of Object.values(record)) {
      this.autoRegisterDeep(value);
    }
  }

  /**
   * Pass 2: Recursively walk and apply masking (all people already registered).
   */
  private applyMasking(obj: unknown): unknown {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj === 'number' || typeof obj === 'boolean') return obj;

    if (typeof obj === 'string') {
      return this.maskText(obj);
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => this.applyMasking(item));
    }

    if (typeof obj === 'object') {
      if (!isPlainObject(obj)) return obj;
      const record = obj as Record<string, unknown>;
      const masked: Record<string, unknown> = {};

      for (const [key, value] of Object.entries(record)) {
        // Strip avatar fields entirely
        if (STRIP_FIELDS.has(key)) {
          masked[key] = null;
          continue;
        }

        // Preserve ID fields as-is
        if (ID_FIELDS.has(key)) {
          masked[key] = value;
          continue;
        }

        // Apply targeted masking for known PII field names
        if (NAME_FIELDS.has(key) && typeof value === 'string') {
          masked[key] = this.maskNameField(value);
          continue;
        }

        if (EMAIL_FIELDS.has(key) && typeof value === 'string') {
          masked[key] = this.maskEmailField(value);
          continue;
        }

        // Recurse into nested objects/arrays, maskText on strings
        masked[key] = this.applyMasking(value);
      }
      return masked;
    }

    return obj;
  }

  // --------------------------------------------------------------------------
  // Unmasking
  // --------------------------------------------------------------------------

  /**
   * Replace all pseudonyms in text back to real names/emails.
   */
  unmaskText(text: string): string {
    if (!text) return text;
    if (this.identities.size === 0) return this.unmaskThirdParty(text);

    // Replace masked emails first (they're longer and more specific)
    let result = applyCompiled(text, this.maskedEmailForms());
    // Then pseudonym names.
    //
    // An ALIAS unmasks to the canonical name, never to the form it replaced:
    // one pseudonym has one owner and one owner has one real name. See
    // {@link registerAlias} for why that asymmetry is deliberate.
    result = applyCompiled(result, this.pseudonymForms());

    return this.unmaskThirdParty(result);
  }

  private maskedEmailForms(): CompiledForms | null {
    if (this.compiledMaskedEmails === undefined) {
      const forms = new Map<string, string>();
      for (const [token, userId] of this.maskedEmailIndex) {
        const identity = this.identities.get(userId);
        if (!identity) continue;
        forms.set(token, identity.realEmail);
      }
      this.compiledMaskedEmails = compileSurfaceForms(forms, false);
    }
    return this.compiledMaskedEmails;
  }

  private pseudonymForms(): CompiledForms | null {
    if (this.compiledPseudonyms === undefined) {
      const forms = new Map<string, string>();
      for (const [token, userId] of this.pseudonymIndex) {
        const identity = this.identities.get(userId);
        if (!identity) continue;
        forms.set(token, identity.realName);
      }
      this.compiledPseudonyms = compileSurfaceForms(forms, true);
    }
    return this.compiledPseudonyms;
  }

  /**
   * Restore third-party identifiers. Longest-first so `client_a@external.local`
   * is not partially eaten by a shorter token that prefixes it.
   *
   * A token must never outlive the request that minted it. The map is
   * per-instance, so a `client_a@` that reaches durable storage is unresolvable forever: that is silent corruption,
   * not protection. Unmask before anything is persisted, not just before it is
   * displayed.
   */
  private unmaskThirdParty(text: string): string {
    if (!text || this.thirdPartyReal.size === 0) return text;
    let result = text;
    const entries = [...this.thirdPartyReal.entries()].sort(
      (a, b) => b[0].length - a[0].length
    );
    for (const [token, real] of entries) {
      result = result.replace(new RegExp(escapeRegexStr(token), 'gi'), real);
    }
    return result;
  }

  /**
   * Recursively walk an object and unmask all string values.
   * Inverse of maskObject - restores real names in objects returned to the user
   * (e.g., pending approval args, error details).
   */
  unmaskObject(obj: unknown): unknown {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj === 'number' || typeof obj === 'boolean') return obj;
    if (typeof obj === 'string') return this.unmaskText(obj);

    if (Array.isArray(obj)) {
      return obj.map((item) => this.unmaskObject(item));
    }

    if (typeof obj === 'object') {
      if (!isPlainObject(obj)) return obj;
      const record = obj as Record<string, unknown>;
      const unmasked: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        unmasked[key] = this.unmaskObject(value);
      }
      return unmasked;
    }

    return obj;
  }

  // --------------------------------------------------------------------------
  // Streaming Unmask
  // --------------------------------------------------------------------------

  /**
   * Process a single streaming token. Returns the output that can be safely
   * flushed to the user, and internally buffers text that might be the start
   * of a pseudonym.
   */
  unmaskStreamToken(token: string): { output: string; buffered: string } {
    if (this.identities.size === 0 && this.thirdPartyReal.size === 0) {
      return { output: token, buffered: '' };
    }

    this.streamBuffer += token;

    let output = '';
    let remaining = this.streamBuffer;

    // Try to find and replace complete pseudonym matches in the buffer
    let foundMatch = true;
    while (foundMatch) {
      foundMatch = false;

      for (const [pseudonym, userId] of this.pseudonymIndex) {
        const identity = this.identities.get(userId);
        if (!identity) continue;

        const idx = remaining.toLowerCase().indexOf(pseudonym);
        if (idx !== -1) {
          // Check word boundaries
          const before = idx > 0 ? remaining[idx - 1] : ' ';
          const after = idx + pseudonym.length < remaining.length
            ? remaining[idx + pseudonym.length]
            : ' ';

          if (/\W/.test(before) && /\W/.test(after)) {
            output += remaining.slice(0, idx) + identity.realName;
            remaining = remaining.slice(idx + pseudonym.length);
            foundMatch = true;
            break; // restart the search on the new remaining
          }
        }
      }

      // Also check for masked email matches
      if (!foundMatch) {
        for (const [maskedEmail, userId] of this.maskedEmailIndex) {
          const identity = this.identities.get(userId);
          if (!identity) continue;

          const idx = remaining.toLowerCase().indexOf(maskedEmail);
          if (idx !== -1) {
            output += remaining.slice(0, idx) + identity.realEmail;
            remaining = remaining.slice(idx + maskedEmail.length);
            foundMatch = true;
            break;
          }
        }
      }

      // ...and for third-party tokens. Wiring only `isPrefixOfAnyPseudonym`
      // made the stream BUFFER them correctly and then flush them still masked,
      // which is the worst of both: the user waits, and gets `client_a@` anyway.
      // Longest-first so a shorter token cannot eat a longer one's prefix.
      if (!foundMatch) {
        const byLength = [...this.thirdPartyReal.entries()].sort(
          (a, b) => b[0].length - a[0].length
        );
        for (const [token, real] of byLength) {
          const idx = remaining.toLowerCase().indexOf(token);
          if (idx !== -1) {
            output += remaining.slice(0, idx) + real;
            remaining = remaining.slice(idx + token.length);
            foundMatch = true;
            break;
          }
        }
      }
    }

    // Check if the remaining text could be a prefix of any pseudonym
    if (this.isPrefixOfAnyPseudonym(remaining)) {
      this.streamBuffer = remaining;
      return { output, buffered: remaining };
    }

    // No possible match - flush everything
    output += remaining;
    this.streamBuffer = '';
    return { output, buffered: '' };
  }

  /**
   * Flush any remaining buffered text at stream end.
   * Returns the text as-is (no pseudonym match was found).
   */
  flushStreamBuffer(): string {
    const buf = this.streamBuffer;
    this.streamBuffer = '';
    return buf;
  }

  // --------------------------------------------------------------------------
  // Private helpers
  // --------------------------------------------------------------------------

  /**
   * Check if any suffix of the given text is a prefix of a registered pseudonym
   * or masked email, to decide whether to buffer during streaming.
   */
  private isPrefixOfAnyPseudonym(text: string): boolean {
    if (!text) return false;
    const lower = text.toLowerCase();

    // Only check suffixes up to the length of the longest pseudonym + some margin for emails
    const maxLen = Math.max(this.maxPseudonymLength, 25); // masked emails are ~20 chars
    const startFrom = Math.max(0, lower.length - maxLen);

    for (let i = startFrom; i < lower.length; i++) {
      const suffix = lower.slice(i);

      for (const pseudonym of this.pseudonymIndex.keys()) {
        if (pseudonym.startsWith(suffix) && suffix.length < pseudonym.length) {
          return true;
        }
      }

      for (const maskedEmail of this.maskedEmailIndex.keys()) {
        if (maskedEmail.startsWith(suffix) && suffix.length < maskedEmail.length) {
          return true;
        }
      }

      // Third-party tokens stream like any other pseudonym; without this a
      // `client_a@external.local` split across two SSE frames flushes half of
      // itself to the user unresolved.
      for (const tpToken of this.thirdPartyReal.keys()) {
        if (tpToken.startsWith(suffix) && suffix.length < tpToken.length) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Try to auto-register a person from a record that has id/userId + name + email.
   */
  private tryAutoRegister(record: Record<string, unknown>): void {
    const id = (record.userId ?? record.id) as string | undefined;
    // Support multiple name field conventions (internal: name, Slack: realName/displayName)
    const name = (record.name ?? record.realName ?? record.displayName) as string | undefined;
    const email = record.email as string | undefined;

    if (id && typeof id === 'string' && (name || email)) {
      this.registerPerson(id, name || '', email || '');
    }
  }

  /**
   * Mask a value from a known name field. Looks up in nameIndex first for
   * exact match, then falls back to maskText for partial matches.
   */
  private maskNameField(value: string): string {
    const lower = value.toLowerCase();
    const userId = this.nameIndex.get(lower);
    if (userId) {
      const identity = this.identities.get(userId);
      if (identity) return identity.pseudonym;
    }
    return this.maskText(value);
  }

  /**
   * Mask a value from a known email field. Looks up in emailIndex first.
   */
  private maskEmailField(value: string): string {
    const lower = value.toLowerCase();
    const userId = this.emailIndex.get(lower);
    if (userId) {
      const identity = this.identities.get(userId);
      if (identity) return identity.maskedEmail;
    }
    return this.maskText(value);
  }
}
