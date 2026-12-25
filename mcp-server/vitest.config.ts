import { defineConfig } from 'vitest/config'

// Contract tests: the built server against a real, pinned Cytoscape Web in
// headless Chrome. Run them with `npm run check:contract`, which builds first.
export default defineConfig({
  test: {
    include: ['test/contract/**/*.contract.ts'],
    globalSetup: 'test/contract/globalSetup.ts',
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
