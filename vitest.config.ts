import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: 'node',
    testTimeout: 30_000,
    env: {
      DSH_STARAPI_CACHE_DIR: 'memory',
    },
  },
})
