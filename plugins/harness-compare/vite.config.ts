import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

function inlineCssPlugin(): Plugin {
  return {
    name: 'plugin-inline-css',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      let cssCode = ''
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (fileName.endsWith('.css') && chunk.type === 'asset') {
          cssCode += String(chunk.source)
          delete bundle[fileName]
        }
      }
      if (!cssCode) return
      const injectSnippet = `(function(){if(typeof document==='undefined')return;var css=${JSON.stringify(cssCode)};window.__HC_PLUGIN_STYLE_CSS__=css;var all=document.querySelectorAll('style[data-plugin-style="harness-compare"]');var s=all[0]||document.createElement('style');for(var i=1;i<all.length;i++)all[i].remove();s.setAttribute('data-plugin-style','harness-compare');s.textContent=css;if(!s.parentNode)document.head.appendChild(s);})();\n`
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.isEntry) {
          chunk.code = injectSnippet + chunk.code
        }
      }
    },
  }
}

export default defineConfig({
  plugins: [vue(), inlineCssPlugin()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    target: 'es2022',
    cssCodeSplit: false,
    lib: {
      entry: resolve(__dirname, 'src/client/index.ts'),
      formats: ['es'],
      fileName: () => 'index.js',
    },
    rollupOptions: {
      external: ['vue', 'vue-router', '@workbench/client-sdk'],
    },
  },
})
