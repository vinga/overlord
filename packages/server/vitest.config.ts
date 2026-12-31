import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Every test file runs in a temp home, never the real ~/.claude.
    globalSetup: ['./test/globalSetup.ts'],
    setupFiles: ['./test/isolateHome.ts'],
    // Run the TypeScript sources only. `npm run build` emits compiled copies of
    // every test into `dist/__tests__/`, which vitest would otherwise collect as
    // well — doubling the suite and reporting stale failures from whenever dist
    // was last built.
    // Starting bash, git or python takes seconds on a busy Windows machine.
    ...(process.platform === 'win32' ? { testTimeout: 90_000, hookTimeout: 90_000 } : {}),
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'dist/**'],
  },
});
