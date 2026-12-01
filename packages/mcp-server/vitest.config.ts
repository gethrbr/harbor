import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    // Under HARBOR_EDITION=local, tests run as the local edition, with no plug.
    setupFiles: process.env.HARBOR_EDITION === 'local' ? [] : ['src/__tests__/setup-cloud-plug.ts'],
    // The boot suite spawns `src/index.ts` as a child process (see
    // `__tests__/boot/boot-helper.ts`), so its cases take 0.5 to 1.5 s each
    // against vitest's 5s default.
    testTimeout: 30_000,
    hookTimeout: 90_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        // Test scaffolding, not product code.
        'src/__tests__/**',
        // Excluded but tested: `src/__tests__/boot/*.test.ts` boots it as a
        // child process, the only way to observe the fail-closed guards (they
        // throw during module evaluation) and a real `initialize` over a
        // socket. v8 coverage instruments this process, not that one, so it
        // would report a misleading 0%.
        'src/index.ts',
        // Same reason: `__tests__/boot/stdio.test.ts` spawns it and speaks real
        // JSON-RPC over stdin and stdout, out of process.
        'src/stdio-dev.ts',
        // Type-only module: it emits no runtime code, so v8 reports 0% for a
        // file that cannot be executed.
        'src/types/index.ts',
      ],
    },
  },
});
