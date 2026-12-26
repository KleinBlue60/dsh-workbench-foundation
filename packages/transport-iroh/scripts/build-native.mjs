import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = resolve(pkgRoot, 'Cargo.toml')
const releaseDir = resolve(pkgRoot, 'target', 'release')
const distDir = resolve(pkgRoot, 'dist')

function getNativeLibName() {
  if (process.platform === 'win32') return 'workbench_transport_iroh.dll'
  if (process.platform === 'darwin') return 'libworkbench_transport_iroh.dylib'
  return 'libworkbench_transport_iroh.so'
}

const outNodeName = `workbench-transport-iroh.${process.platform}-${process.arch}.node`
const outNodePath = resolve(distDir, outNodeName)
const builtLibPath = resolve(releaseDir, getNativeLibName())

const skipIfExists = process.env.WORKBENCH_SKIP_NATIVE_REBUILD === '1' && existsSync(outNodePath)
if (!skipIfExists) {
  const result = spawnSync(
    'cargo',
    ['build', '--release', '-p', 'workbench-transport-iroh', '--manifest-path', manifestPath],
    {
      cwd: pkgRoot,
      stdio: 'inherit',
    },
  )
  if (result.error) {
    console.error(`[transport-iroh] Failed to run cargo: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
  if (!existsSync(builtLibPath)) {
    console.error(`[transport-iroh] Expected native library not found: ${builtLibPath}`)
    process.exit(1)
  }
  mkdirSync(distDir, { recursive: true })
  copyFileSync(builtLibPath, outNodePath)
  console.log(`Built ${outNodePath}`)
} else {
  console.log(`Skipped native rebuild; using existing ${outNodePath}`)
}
