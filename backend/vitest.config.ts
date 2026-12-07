import { defineConfig } from 'vitest/config';
// One test file at a time: each in-process platform runs seven embedded Postgres instances (PGlite).
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], testTimeout: 600000, hookTimeout: 120000, pool: 'forks', fileParallelism: false, env: { LOG_LEVEL: 'error', RESCORE_BATCH: '25' } },
});
