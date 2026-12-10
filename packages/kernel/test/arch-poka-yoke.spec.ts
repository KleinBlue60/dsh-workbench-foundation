import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { RpcParamsFor, RpcResultFor } from '@workbench/shared'
import { checkPathWithinRoot, isWithinPath, safeJoin } from '../src/services/fs-fence.js'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')

describe('Architecture Poka-Yoke & Canonical FS Fence (AH-01..AH-04)', () => {
  const tempDirs: string[] = []

  const mkTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterAll(() => {
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it('passes the deterministic repository architecture gate (scripts/check-arch.mjs)', () => {
    const out = execFileSync(process.execPath, [resolve(WORKSPACE_ROOT, 'scripts/check-arch.mjs')], {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf8',
    })
    expect(out).toContain('Architecture check passed')
  })

  it('normalizes un-resolved relative paths and blocks traversal/junction escapes in canonical fs-fence', () => {
    const base = mkTmp('wb-fs-fence-')
    const rootDir = join(base, 'sandbox')
    const outsideDir = join(base, 'outside')
    mkdirSync(join(rootDir, 'sub'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.txt'), 'nope', 'utf8')

    // Un-resolved `..` segments must NEVER trick isWithinPath
    expect(isWithinPath(join(rootDir, 'sub', '..', '..', 'outside'), rootDir)).toBe(false)
    expect(isWithinPath(join(rootDir, 'sub', '..', 'inside.txt'), rootDir)).toBe(true)

    expect(safeJoin(rootDir, '../outside/secret.txt')).toBeNull()
    expect(safeJoin(rootDir, 'bad\0file.txt')).toBeNull()
    expect(safeJoin(rootDir, '\\\\server\\share\\x')).toBeNull()
    expect(safeJoin(rootDir, 'sub/ok.txt')).toBe(join(rootDir, 'sub', 'ok.txt'))

    // Directory junction / symlink pointing outside rootDir must be blocked
    const escapeLink = join(rootDir, 'escape-link')
    symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
    expect(safeJoin(rootDir, 'escape-link/secret.txt')).toBeNull()
    expect(checkPathWithinRoot(rootDir, join(escapeLink, 'secret.txt')).allowed).toBe(false)
  })

  it('resolves unregistered RPC methods to unknown rather than any in RpcResultFor', () => {
    type PingRes = RpcResultFor<'sys:ping'>
    type UnknownRes = RpcResultFor<'unregistered:custom.method'>
    type UnknownParams = RpcParamsFor<'unregistered:custom.method'>

    const pingCheck: PingRes = { pong: true, ts: 1 }
    expect(pingCheck.pong).toBe(true)

    // Compile-time proof that UnknownRes is `unknown` (not `any`):
    // `any` would satisfy `1 extends (0 & UnknownRes)`, whereas `unknown` evaluates to `false`.
    type IsAny<T> = 0 extends 1 & T ? true : false
    const resultIsAny: IsAny<UnknownRes> = false
    const paramsIsAny: IsAny<UnknownParams> = false
    expect(resultIsAny).toBe(false)
    expect(paramsIsAny).toBe(false)
  })
})
