import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

function importMapPlugin(): Plugin {
  const importMap = {
    imports: {
      vue: '/vendor/vue.js',
      'vue-router': '/vendor/vue-router.js',
      '@workbench/client-sdk': '/vendor/client-sdk.js',
    },
  }
  return {
    name: 'workbench-importmap',
    apply: 'build',
    transformIndexHtml(html) {
      return {
        html,
        tags: [
          {
            tag: 'script',
            attrs: { type: 'importmap' },
            children: JSON.stringify(importMap),
            injectTo: 'head-prepend',
          },
        ],
      }
    },
  }
}

export default defineConfig({
  plugins: [vue(), importMapPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      preserveEntrySignatures: 'exports-only',
      input: {
        main: resolve(__dirname, 'index.html'),
        'vendor/vue': resolve(__dirname, 'src/vendor/vue.ts'),
        'vendor/vue-router': resolve(__dirname, 'src/vendor/vue-router.ts'),
        'vendor/client-sdk': resolve(__dirname, 'src/vendor/client-sdk.ts'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name.startsWith('vendor/')) {
            return '[name].js'
          }
          return 'assets/[name]-[hash].js'
        },
        chunkFileNames: 'assets/chunk-[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
})
