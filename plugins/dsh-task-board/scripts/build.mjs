import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hostOutFile = resolve(pkgRoot, 'lib', 'index.js')
const clientOutFile = resolve(pkgRoot, 'lib', 'client.js')
const mcpOutFile = resolve(pkgRoot, 'lib', 'antigravity-mcp.js')
const hookOutFile = resolve(pkgRoot, 'lib', 'antigravity-hook.js')
mkdirSync(dirname(hostOutFile), { recursive: true })

const CLIENT_STATIC_GUARDS = [
  { label: 'node:* builtin import', regex: /\bnode:[a-z0-9_-]+/i },
  { label: 'forbidden dsh-client-ui-primitives import', regex: /@deepseek-ai\/dsh-client-ui-primitives/i },
  { label: 'forbidden <iframe> tag', regex: /<iframe\b/i },
  { label: 'forbidden MOCK-ONLY marker', regex: /MOCK-ONLY/i },
  { label: 'forbidden Node Buffer reference', regex: /\bBuffer\b/ },
  { label: 'forbidden TypeScript suppression comment', regex: /@ts-(ignore|expect-error|nocheck)\b/ },
]

function wrapClientModule(cjsSource) {
  return [
    'window.__ModuleLoader__.load({',
    '  id: "@workbench/dsh-task-board",',
    '  factory: function (require) {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    cjsSource.trimEnd(),
    '    return module.exports;',
    '  },',
    '});',
    '',
  ].join('\n')
}

await build({
  entryPoints: [resolve(pkgRoot, 'src', 'index.ts')],
  outfile: hostOutFile,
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

const clientResult = await build({
  entryPoints: [resolve(pkgRoot, 'src', 'client', 'index.ts')],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  jsx: 'transform',
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment',
  loader: {
    '.css': 'text',
  },
  external: ['react', 'react-dom'],
  sourcemap: false,
})

const clientChunk = clientResult.outputFiles?.[0]?.text ?? ''
if (!clientChunk) {
  throw new Error('Client esbuild produced empty output')
}

for (const guard of CLIENT_STATIC_GUARDS) {
  if (guard.regex.test(clientChunk)) {
    throw new Error(`Client bundle failed static guard: ${guard.label}`)
  }
}

writeFileSync(clientOutFile, wrapClientModule(clientChunk), 'utf8')

await build({
  entryPoints: [resolve(pkgRoot, 'src', 'antigravity-mcp.ts')],
  outfile: mcpOutFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  external: ['node:*'],
})

await build({
  entryPoints: [resolve(pkgRoot, 'src', 'antigravity-hook.ts')],
  outfile: hookOutFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  external: ['node:*'],
})

console.log(
  `Built host=${hostOutFile} (${statSync(hostOutFile).size} B) client=${clientOutFile} (${statSync(clientOutFile).size} B) mcp=${statSync(mcpOutFile).size} B hook=${statSync(hookOutFile).size} B`,
)
