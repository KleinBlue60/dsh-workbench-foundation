import { mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outFile = resolve(pkgRoot, 'lib', 'index.js')
mkdirSync(dirname(outFile), { recursive: true })

await build({
  entryPoints: [resolve(pkgRoot, 'src', 'index.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  external: ['@deepseek-ai/cordis', 'node:*'],
  banner: {
    js: [
      "import { createRequire as __dshCreateRequire } from 'node:module';",
      'const require = __dshCreateRequire(import.meta.url);',
    ].join('\n'),
  },
})

console.log(`Built ${outFile} (${statSync(outFile).size} B)`)
