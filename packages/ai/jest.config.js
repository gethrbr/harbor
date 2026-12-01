/**
 * The suite runs through ts-jest's CommonJS transform, not native ESM. `jest.mock`
 * hoisting, `jest.requireActual` and the `moduleNameMapper` below all assume CJS.
 * `isolatedModules` is set in tsconfig.json, where ts-jest reads it.
 */
/** @type {import('jest').Config} */
export default {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.ts?(x)', '**/?(*.)+(spec|test).ts?(x)'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  // Map .js extensions to .ts for Jest module resolution
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  // Clear mocks between tests
  clearMocks: true,
  // Restore mocks after each test
  restoreMocks: true,
};
