#!/usr/bin/env node
/**
 * Safely configures repository Git hooks (`core.hooksPath = .githooks`)
 * when `.git` is present. Silent no-op in non-git environments (e.g. tarball installs).
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const gitEntry = join(ROOT, '.git')
const hooksDir = join(ROOT, '.githooks')

if (existsSync(gitEntry) && existsSync(hooksDir)) {
  try {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true,
    })
  } catch {
    // Non-fatal if git binary is absent or repository is read-only
  }
}
