import { builtinModules } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
])

const EXTERNAL_PACKAGES = new Set([
  '@workbench/kernel',
  '@workbench/shared',
  'cordis',
  'schemastery',
  'js-yaml',
])

export default defineConfig({
  build: {
    outDir: 'dist/server',
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    sourcemap: true,
    lib: {
      entry: resolve(__dirname, 'src/server/index.ts'),
      formats: ['es'],
      fileName: () => 'index.js',
    },
    rollupOptions: {
      external: (id) => NODE_BUILTINS.has(id) || EXTERNAL_PACKAGES.has(id),
      output: {
        exports: 'named',
      },
    },
  },
})
