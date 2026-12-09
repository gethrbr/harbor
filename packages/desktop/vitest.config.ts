import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    // Before any test file: a scratch HOME, so nothing reaches the real one.
    setupFiles: ['src/__tests__/_isolate-home.ts'],
  },
});
