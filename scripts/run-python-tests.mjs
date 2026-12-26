#!/usr/bin/env node
/**
 * Cross-platform zero-dependency Python 3.10+ unittest runner (`pnpm run test:py`).
 * Resolves `WORKBENCH_PYTHON`, `python3`, or `python` and sets `PYTHONUTF8=1`.
 */

import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const candidates = [
  process.env.WORKBENCH_PYTHON?.trim(),
  process.platform === 'win32' ? 'python' : 'python3',
  process.platform === 'win32' ? 'python3' : 'python',
].filter(Boolean)

function pickPython() {
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
    })
    if (probe.status === 0 && /Python 3\.(1[0-9]|[2-9]\d)/.test(`${probe.stdout}${probe.stderr}`)) {
      return bin
    }
  }
  return null
}

const py = pickPython()
if (!py) {
  console.error('[test:py] Python 3.10+ interpreter not found in PATH (set WORKBENCH_PYTHON).')
  process.exit(1)
}

const res = spawnSync(
  py,
  ['-m', 'unittest', 'discover', '-s', 'packages/node-sdk-py/tests', '-p', 'test_*.py', '-v'],
  {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1' },
  },
)
process.exit(res.status ?? 1)
