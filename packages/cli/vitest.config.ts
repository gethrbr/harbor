import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    // Before any test file: a test that times out must never finish in the real
    // HOME. See the file.
    setupFiles: ['src/__tests__/_isolate-home.ts'],
  },
});
