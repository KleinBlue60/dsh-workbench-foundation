import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
    include: [
      'packages/*/test/**/*.{spec,test}.ts',
      'nodes/*/test/**/*.{spec,test}.ts',
      'plugins/*/test/**/*.{spec,test}.ts',
      'scripts/test/**/*.spec.ts',
      'tests/contracts/**/*.spec.ts',
    ],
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
