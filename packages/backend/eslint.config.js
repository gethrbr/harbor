const js = require('@eslint/js');
const typescript = require('@typescript-eslint/eslint-plugin');
const typescriptParser = require('@typescript-eslint/parser');
const prettier = require('eslint-plugin-prettier');
const importPlugin = require('eslint-plugin-import');

module.exports = [
  js.configs.recommended,
  {
    // Includes `mjs`/`cjs` so operator tools under `src/scripts/` are linted.
    // Under ESLint 9 flat config matching comes from this glob alone; `--ext` is ignored.
    files: ['src/**/*.{js,mjs,cjs,ts}'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        global: 'readonly',
        module: 'readonly',
        require: 'readonly',
        exports: 'readonly',
        fetch: 'readonly',
        Response: 'readonly',
        RequestInit: 'readonly',
        URLSearchParams: 'readonly',
        AbortController: 'readonly',
        NodeJS: 'readonly',
        setInterval: 'readonly',
        Express: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': typescript,
      prettier: prettier,
      import: importPlugin,
    },
    rules: {
      ...typescript.configs.recommended.rules,
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_'
      }],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-expressions': [
        'error',
        {
          allowShortCircuit: true,
          allowTernary: true,
          allowTaggedTemplates: true,
        },
      ],
      '@typescript-eslint/no-require-imports': 'warn',
      // LLM chokepoint guard (dev aid; authoritative check is the Jest test
      // src/__tests__/architecture/no-llm-leak.test.ts, which also catches
      // dynamic imports). Route LLM calls through packages/ai/src/lib/llm.ts.
      '@typescript-eslint/no-restricted-imports': [
        'warn',
        {
          paths: [
            {
              name: 'ai',
              importNames: [
                'generateText',
                'streamText',
                'generateObject',
                'streamObject',
              ],
              message:
                'Route LLM calls through the chokepoint (packages/ai/src/lib/llm.ts), not the ai SDK directly.',
              allowTypeImports: true,
            },
          ],
          patterns: [
            {
              group: ['@ai-sdk/*', '@anthropic-ai/sdk'],
              message:
                "Use Harbor's LLM chokepoint (packages/ai/src/lib/llm.ts) instead of the provider SDK.",
              allowTypeImports: true,
            },
          ],
        },
      ],
      'no-console': 'off', // Allow console statements in backend
      'no-undef': 'off', // TypeScript handles this
      'no-case-declarations': 'off',
      'no-empty': 'warn',
      'no-duplicate-case': 'error',
      'no-constant-binary-expression': 'error',
      'no-control-regex': 'warn',
      'no-useless-escape': 'warn',
      'prettier/prettier': ['error', {}, { usePrettierrc: true }],
      'import/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', ['parent', 'sibling']],
          'newlines-between': 'always',
          alphabetize: {
            order: 'asc',
            caseInsensitive: true,
          },
        },
      ],
    },
    settings: {
      'import/resolver': {
        typescript: {},
      },
    },
  },
  {
    // `import/order` is off inside `src/__tests__`. A `jest.mock(...)` factory has
    // to sit above the imports whose modules it replaces, so test imports split
    // into groups around the mocks, and the rule's fixes would hoist an import
    // above the mock. `no-unused-vars` and `tsc` still catch dead and missing
    // imports.
    files: ['src/__tests__/**/*.{js,mjs,cjs,ts}'],
    rules: {
      'import/order': 'off',
    },
  },
  {
    // LLM chokepoint allowlist: files permitted to use the AI SDK directly.
    // Keep in sync with ALLOWLIST in
    // src/__tests__/architecture/no-llm-leak.test.ts.
    files: [
      'src/services/workspace-ai-provider.service.ts',
      'src/services/ai-employee/agent-runtime.ts',
      'src/services/ai-employee/brain/intelligence-generator.service.ts',
      'src/services/task-routing.service.ts',
      'src/services/knowledge-graph.service.ts',
      'src/services/contradiction.service.ts',
      'src/services/workflow/nodes/actions/llm-action.node.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': 'off',
    },
  },
  {
    // One-shot operator tools and test harnesses (`scripts/`, `test/`), not shipped
    // code. The rule set is the correctness half of `src/`'s without the
    // house-style half: no `prettier/prettier` and no `import/order`. What stays
    // catches rot: unused bindings, duplicate keys, unreachable code.
    files: ['scripts/**/*.{js,ts,mjs}', 'test/**/*.{js,ts,mjs}'],
    // Many scripts open with `/* eslint-disable no-console */`. `no-console` is
    // off below, so reporting those as unused directives would only add noise.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    languageOptions: {
      parser: typescriptParser,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        global: 'readonly',
        module: 'readonly',
        require: 'readonly',
        exports: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        AbortController: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        NodeJS: 'readonly',
      },
    },
    plugins: { '@typescript-eslint': typescript },
    rules: {
      // The base rule double-reports everything the TS one catches, and does not
      // understand type-only bindings. One answer, not two.
      'no-unused-vars': 'off',
      'no-case-declarations': 'off', // as in src/ above
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      // A gate is allowed to shape raw query rows; it is not allowed to rot.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-console': 'off',
      'no-undef': 'off', // TypeScript handles this; typecheck:scripts is the gate
      'no-empty': 'warn',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-constant-binary-expression': 'error',
      'no-useless-escape': 'warn',
      'no-control-regex': 'warn',
    },
  },
  {
    ignores: [
      'node_modules/**',
      'build/**',
      'dist/**',
      'uploads/**',
      'logs/**',
      '*.config.js',
      '*.config.ts',
      'prisma/migrations/**',
    ],
  },
];