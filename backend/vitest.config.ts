import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], testTimeout: 600000, hookTimeout: 120000, pool: 'forks', env: { LOG_LEVEL: 'error', RESCORE_BATCH: '25' } },
});
