import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/lib/**',
      '**/archive/**',
      '**/.devflow/**',
      '**/.worktrees/**',
      '**/.workbench-data/**',
    ],
  },
})
