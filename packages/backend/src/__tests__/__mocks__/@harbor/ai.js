// Mock for @harbor/ai package
module.exports = {
  generateCompletion: jest.fn().mockResolvedValue({
    text: 'Mocked AI response',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  }),
  generateStructuredObject: jest.fn().mockResolvedValue({
    data: { result: 'mocked' },
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  }),
  trackTokenUsage: jest.fn().mockResolvedValue(undefined),
  GPT_4O: 'gpt-4o',
  GPT_4O_MINI: 'gpt-4o-mini',
  GPT_4_1_MINI: 'gpt-4.1-mini-2025-04-14',
  CLAUDE_HAIKU_4_5: 'claude-haiku-4-5-20251001',
  CLAUDE_HAIKU_5_5: 'claude-haiku-5-5',
  CLAUDE_SONNET_5: 'claude-sonnet-5',
  getModel: jest.fn(),
  getModelByName: jest.fn(),
  embedTexts: jest.fn().mockResolvedValue([]),
  embedText: jest.fn().mockResolvedValue([]),
  getEmbeddingMeterFailures: jest
    .fn()
    .mockReturnValue({ count: 0, lastError: null }),
  cosineSimilarity: jest.fn().mockReturnValue(0),
  // Every provider has a key by default: suites that mock a classifier or a
  // completion are written for a world where the model would run. A keyless
  // install takes other paths, so the suites for it set this
  // false themselves (`capture-agent-check`, `staging-needs-check`).
  isProviderAvailable: jest.fn().mockReturnValue(true),
  calculateCost: jest.fn().mockReturnValue(0),
  calculateCostPrecise: jest.fn().mockReturnValue(0),
  // Metering chokepoint hook seam
  registerMeterHook: jest.fn(),
  // Spend gate seam
  registerSpendGate: jest.fn(),
  registerSubscriptionReader: jest.fn(),
  checkSpendGate: jest.fn().mockResolvedValue(undefined),
  isSpendGateRefusal: jest.fn(
    (error) =>
      typeof error === 'object' &&
      error !== null &&
      error[Symbol.for('harbor.spendGateRefusal')] === true
  ),
  resolveModelSelection: jest
    .fn()
    .mockReturnValue({ provider: 'openai', model: 'gpt-4o-mini' }),
  PIIMaskingContext: (() => {
    const maskText = jest.fn((text) => text);
    const unmaskText = jest.fn((text) => text);
    const registerPerson = jest.fn((userId, name, email) => ({
      userId,
      realName: name,
      realEmail: email,
      pseudonym: name,
      maskedEmail: email,
    }));
    // Alias registration returns true so `registerRoster` reads as having
    // accepted the form. The REAL guards (length floor, pseudonym collision,
    // re-pointing) live in packages/ai and are proven against the real class in
    // `ai/src/lib/__tests__/pii-masking.test.ts`; asserting them here would
    // only be asserting this file.
    const registerAlias = jest.fn(() => true);
    class PIIMaskingContext {
      constructor() {
        PIIMaskingContext.instances.push(this);
      }
      registerPerson(userId, name, email) {
        return registerPerson(userId, name, email);
      }
      registerAlias(userId, surfaceForm) {
        return registerAlias(userId, surfaceForm);
      }
      maskText(text) {
        return maskText(text);
      }
      unmaskText(text) {
        return unmaskText(text);
      }
      maskObject(obj) {
        return obj;
      }
      unmaskObject(obj) {
        return obj;
      }
      unmaskStreamToken(token) {
        return { output: token, buffered: '' };
      }
      flushStreamBuffer() {
        return '';
      }
    }
    PIIMaskingContext.instances = [];
    PIIMaskingContext.maskText = maskText;
    PIIMaskingContext.unmaskText = unmaskText;
    PIIMaskingContext.registerPerson = registerPerson;
    PIIMaskingContext.registerAlias = registerAlias;
    /** Reset every handle AND the identity defaults. Call in `beforeEach`. */
    PIIMaskingContext.resetMock = () => {
      PIIMaskingContext.instances.length = 0;
      maskText.mockReset().mockImplementation((text) => text);
      unmaskText.mockReset().mockImplementation((text) => text);
      registerPerson.mockReset().mockImplementation((userId, name, email) => ({
        userId,
        realName: name,
        realEmail: email,
        pseudonym: name,
        maskedEmail: email,
      }));
      registerAlias.mockReset().mockImplementation(() => true);
    };
    return PIIMaskingContext;
  })(),

  maskWith: (context) => ({ posture: 'mask', context }),
  maskIdentifiers: () => ({ posture: 'mask-identifiers' }),
  attestNoThirdPartyText: (why) => {
    // Throws exactly as the real one does - a backend test must not be able to
    // pass a blank reason that production would reject.
    if (!why || why.trim().length === 0) {
      throw new Error(
        'attestNoThirdPartyText requires a reason - an unexplained attestation is a forgotten one'
      );
    }
    return { posture: 'attested', claim: 'no-third-party-text', why };
  },
  // The escaping the chat agent applies to every tool result. Identity here;
  // `chat-approval-shows-the-stored-proposal.test.ts` swaps in the real one,
  // because the quote check it guards is about exactly what this changes.
  sanitizeToolResult: jest.fn((value) => value),

  // Provide real validateUserInput for security tests (re-exported from ai package)
  validateUserInput: jest.fn().mockResolvedValue({
    isValid: true,
    blocked: false,
    violations: [],
    riskScore: 0,
  }),
};
