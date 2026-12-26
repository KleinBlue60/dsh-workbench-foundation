#!/usr/bin/env node
/**
 * Bundle Freshness Gate (`pnpm run check:bundles`).
 *
 * Verifies that tracked esbuild outputs under `packages/dsh-gateway/lib/*.js`
 * and `plugins/dsh-task-board/lib/*.js` exist, are non-empty, and have zero
 * uncommitted working-tree drift after `pnpm run build`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE_GLOBS = [
  'packages/dsh-gateway/lib/*.js',
  'plugins/dsh-task-board/lib/*.js',
  'plugins/dsh-cua-mobile-view/lib/*.js',
]

function runGit(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  }).trim()
}

const tracked = runGit(['ls-files', '--', ...BUNDLE_GLOBS])
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean)

if (tracked.length === 0) {
  console.error('[check:bundles] No tracked bundle files matched:', BUNDLE_GLOBS.join(', '))
  process.exit(1)
}

const missing = tracked.filter((rel) => {
  const abs = join(ROOT, rel)
  return !existsSync(abs) || statSync(abs).size === 0
})
if (missing.length > 0) {
  console.error('[check:bundles] Missing or empty bundle(s):')
  for (const f of missing) console.error(`  • ${f}`)
  process.exit(1)
}

const drifted = runGit(['diff', '--name-only', '--', ...tracked])
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean)

if (drifted.length > 0) {
  console.error('[check:bundles] Tracked bundle drift detected after build. Rebuild and commit:')
  for (const f of drifted) console.error(`  • ${f}`)
  process.exit(1)
}

console.log(`✅ Bundle freshness check passed (${tracked.length} tracked bundles clean).`)
