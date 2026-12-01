module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  forceExit: true,
  testTimeout: 60000,
  maxWorkers: 1, // Run tests serially to avoid DB connection pool exhaustion
  setupFiles: ['<rootDir>/src/__tests__/jest-env-bootstrap.js'],
  setupFilesAfterEnv: ['<rootDir>/src/__tests__/setup.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    'p-retry': '<rootDir>/src/__tests__/__mocks__/p-retry.js',
    '^@harbor/ai$': '<rootDir>/src/__tests__/__mocks__/@harbor/ai.js',
    // The second entry point shares the hand mock, so one jest.mock of either
    // name covers both.
    '^@harbor/ai/cloud$': '<rootDir>/src/__tests__/__mocks__/@harbor/ai.js',
    // Not mocked, and pointed at source rather than the sibling's `dist`.
    // The credential catalog is the last gate before bytes reach a model or a
    // log sink, so tests must run the real patterns, and a stale build must not
    // pass. It is a zero-import leaf, so nothing behind it needs transforming.
    '^@harbor/ai/secret-patterns$':
      '<rootDir>/../ai/src/lib/secret-patterns.ts',
    // Same reason as `secret-patterns` above. The root `@harbor/ai` mapping is a
    // mock whose `PIIMaskingContext.maskText` returns its input. That is fine
    // for wiring tests but wrong for the suite that must observe real masking
    // (`__tests__/security/transport-egress-proof.test.ts`).
    '^@harbor/ai/pii-masking$':
      '<rootDir>/../ai/src/lib/pii-masking.ts',
    // `packages/ai` is ESM and writes relative imports with a `.js` extension
    // (`./pii-detect.js`). Jest resolves the two leaves above from that package's
    // source, so stripping the extension lets it find the `.ts` beside it.
    // Safe globally because it only matches relative specifiers, and backend
    // source is CommonJS with no relative `.js` imports of its own.
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^@tiptap/html(.*)$': '<rootDir>/src/__tests__/__mocks__/@tiptap/html.js',
  },
  testMatch: ['**/__tests__/**/*.test.ts?(x)', '**/?(*.)+(spec|test).ts?(x)'],
  // Real-infra e2e tests (*.e2e.test.ts) need an isolated Postgres (and, for the
  // import suite, a live Redis) and are excluded from the default `npm test` run.
  // Opt in with IMPORT_E2E=1 (import suite) or KG_AUTO_E2E=1 (KG auto-mode suite);
  // each npm script also passes a path filter so only its own e2e files run.
  testPathIgnorePatterns: [
    '/node_modules/',
    ...(process.env.IMPORT_E2E || process.env.KG_AUTO_E2E
      ? []
      : ['\\.e2e\\.test\\.ts$']),
  ],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {
      isolatedModules: true, // Faster compilation, less memory usage
    }],
    // `jose` v6 ships ESM-only. Let ts-jest transpile its `.js` so
    // `import { ... } from 'jose'` resolves in the CJS jest runtime.
    '^.+\\.m?js$': ['ts-jest', {
      isolatedModules: true,
    }],
  },
  // Default Jest ignores all of node_modules from transform. Override
  // so jose (ESM-only) gets transformed alongside source files.
  // `marked` is ESM-only for the same reason and is used by
  // `lib/utils/doc-markdown.ts`. Node 23 loads it fine at runtime via
  // require(esm); jest's CJS runtime does not, so it needs transforming.
  transformIgnorePatterns: ['/node_modules/(?!(jose|marked)/)'],
  workerIdleMemoryLimit: '512MB', // Restart workers if they exceed this memory
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  // Coverage disabled by default - use --coverage flag to enable
  collectCoverage: false,
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/*.d.ts',
  ],
}; 