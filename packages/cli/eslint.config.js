import eslint from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';

// The rule set follows packages/backend/eslint.config.js, without its two
// house-style rules: this package is not prettier-formatted, so
// `prettier/prettier` and `import/order` would only ask to reformat it.

const unusedVars = [
  'error',
  {
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    caughtErrorsIgnorePattern: '^_',
  },
];

// Node's globals, for the plain `.mjs` files tsc does not check: there
// `no-undef` is the only thing that catches a misspelt name.
const nodeGlobals = {
  console: 'readonly',
  process: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  fetch: 'readonly',
  Response: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setImmediate: 'readonly',
  structuredClone: 'readonly',
};

export default [
  { ignores: ['dist/**', 'hooks/**', 'node_modules/**'] },
  {
    files: ['src/**/*.ts', 'src/**/*.mts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: {
      ...eslint.configs.recommended.rules,
      ...tseslint.configs.recommended.rules,
      // TypeScript already checks names, and knows Node's globals.
      'no-undef': 'off',
      'no-case-declarations': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': unusedVars,
      '@typescript-eslint/no-unused-expressions': [
        'error',
        {
          allowShortCircuit: true,
          allowTernary: true,
          allowTaggedTemplates: true,
        },
      ],
    },
  },
  {
    // The hook scripts, the binary entry and the operator tools: plain ESM that
    // tsc does not type-check.
    files: ['src/**/*.mjs', 'bin/**/*.mjs', 'scripts/**/*.mjs', 'e2e/**/*.mjs', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: nodeGlobals,
    },
    rules: {
      ...eslint.configs.recommended.rules,
      'no-unused-vars': unusedVars,
    },
  },
  {
    // These match control bytes (ESC, NUL, BEL) on purpose: the two hook files
    // strip them from text bound for a terminal, and the tests check that.
    files: [
      'src/hooks/_printable.mjs',
      'src/hooks/_capture-hints.mjs',
      'src/__tests__/**/*.ts',
    ],
    rules: { 'no-control-regex': 'off' },
  },
];
