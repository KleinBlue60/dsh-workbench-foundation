import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../scripts/doctor.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DSH_ENGINE_RE =
  /^\^(?:0\.3\.0-rc\.1|0\.4\.0(?:-[0-9A-Za-z.-]+)?)(?:\s*\|\|\s*\^0\.4\.0(?:-[0-9A-Za-z.-]+)?)?$/
const TOP_LEVEL_INJECT_RE =
  /^\s*export\s+(?:(?:const|let|var)\s+inject\b|\{[^}]*\binject\b[^}]*\})/m

interface PkgJson {
  name?: string
  engines?: { dsh?: string }
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  optionalDependencies?: Record<string, string>
}

function readPkg(relDir: string): PkgJson {
  return JSON.parse(readFileSync(join(ROOT, relDir, 'package.json'), 'utf8')) as PkgJson
}

function listSubdirs(relDir: string): string[] {
  const abs = join(ROOT, relDir)
  if (!existsSync(abs)) return []
  return readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(abs, d.name, 'package.json')))
    .map((d) => `${relDir}/${d.name}`)
}

function walkTsFiles(relDir: string, out: string[] = []): string[] {
  const abs = join(ROOT, relDir)
  if (!existsSync(abs)) return out
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'lib') continue
    const rel = `${relDir}/${ent.name}`
    if (ent.isDirectory()) walkTsFiles(rel, out)
    else if (/\.(ts|tsx|js|mjs)$/.test(ent.name)) out.push(rel)
  }
  return out
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function sha256IfExists(filePath: string): string | null {
  if (!existsSync(filePath)) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

describe('Frozen Repository Invariants & Contracts', () => {
  it('enforces @workbench/protocol zero-dependency pure leaf invariant', () => {
    const pkg = readPkg('packages/protocol')
    expect(pkg.dependencies ?? {}).toEqual({})
    for (const relFile of walkTsFiles('packages/protocol/src')) {
      const cleaned = stripComments(readFileSync(join(ROOT, relFile), 'utf8'))
      expect(cleaned, `${relFile} must not import node:*`).not.toMatch(/['"]node:/)
      expect(cleaned, `${relFile} must not import @workbench/*`).not.toMatch(/['"]@workbench\//)
      expect(cleaned, `${relFile} must not import cordis/@deepseek-ai`).not.toMatch(/['"](?:cordis|@deepseek-ai\/)/)
    }
  })

  it('enforces one-way workspace dependency direction (packages/* & nodes/* never depend on plugins/*)', () => {
    const pluginDirs = listSubdirs('plugins')
    const pluginNames = pluginDirs.map((d) => readPkg(d).name).filter((n): n is string => Boolean(n))
    expect(pluginNames.length).toBeGreaterThan(0)

    for (const pkgDir of [...listSubdirs('packages'), ...listSubdirs('nodes')]) {
      const pkg = readPkg(pkgDir)
      const allDeps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.peerDependencies,
        ...pkg.optionalDependencies,
      }
      for (const pluginName of pluginNames) {
        expect(allDeps[pluginName], `${pkgDir}/package.json must not depend on ${pluginName}`).toBeUndefined()
      }
      for (const srcFile of walkTsFiles(`${pkgDir}/src`)) {
        const cleaned = stripComments(readFileSync(join(ROOT, srcFile), 'utf8'))
        for (const pluginName of pluginNames) {
          expect(cleaned, `${srcFile} must not import ${pluginName}`).not.toContain(`'${pluginName}`)
          expect(cleaned, `${srcFile} must not import ${pluginName}`).not.toContain(`"${pluginName}`)
        }
      }
    }
  })

  it('enforces DSH plugin manifest rules and bans top-level export const inject', () => {
    const dshPkgs = ['packages/dsh-gateway', ...listSubdirs('plugins')]
    for (const relDir of dshPkgs) {
      const pkg = readPkg(relDir)
      expect(pkg.dependencies, `${relDir} dependencies must be {}`).toEqual({})
      expect(pkg.engines?.dsh ?? '', `${relDir} engines.dsh`).toMatch(DSH_ENGINE_RE)
      for (const [dep, spec] of Object.entries(pkg.optionalDependencies ?? {})) {
        expect(spec.startsWith('workspace:'), `${relDir} optionalDependencies.${dep}`).toBe(false)
      }
      for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
        expect(peer).not.toBe('@deepseek-ai/cordis')
        expect(pkg.peerDependenciesMeta?.[peer]?.optional, `${relDir} peer ${peer} must be optional`).toBe(true)
      }

      const entryPath = join(ROOT, relDir, 'src', 'index.ts')
      expect(existsSync(entryPath), `missing ${relDir}/src/index.ts`).toBe(true)
      const cleaned = stripComments(readFileSync(entryPath, 'utf8'))
      expect(cleaned, `${relDir}/src/index.ts must not export top-level inject`).not.toMatch(TOP_LEVEL_INJECT_RE)
    }
  })

  it('requires scripts.build and scripts.typecheck across every workspace package', () => {
    const allPkgs = [...listSubdirs('packages'), ...listSubdirs('nodes'), ...listSubdirs('plugins')]
    expect(allPkgs.length).toBeGreaterThanOrEqual(6)
    for (const relDir of allPkgs) {
      const pkg = readPkg(relDir)
      expect(typeof pkg.scripts?.build, `${relDir} missing scripts.build`).toBe('string')
      expect(typeof pkg.scripts?.typecheck, `${relDir} missing scripts.typecheck`).toBe('string')
    }
  })

  it('enforces .githooks/* LF line endings, executable mode, and commit-msg rules', () => {
    const hooks = ['pre-commit', 'pre-push', 'commit-msg']
    for (const h of hooks) {
      const raw = readFileSync(join(ROOT, '.githooks', h), 'utf8')
      expect(raw.startsWith('#!/usr/bin/env sh\n'), `.githooks/${h} must start with LF sh shebang`).toBe(true)
      expect(raw.includes('\r'), `.githooks/${h} must use LF line endings`).toBe(false)
    }

    const staged = execFileSync('git', ['ls-files', '--stage', '.githooks'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim()
    for (const line of staged.split(/\r?\n/).filter(Boolean)) {
      expect(line.startsWith('100755 '), `Git hook must have 100755 mode: ${line}`).toBe(true)
    }

    // Verify commit-msg hook behavior when POSIX sh is available
    const shProbe = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8', windowsHide: true })
    if (shProbe.status === 0) {
      const dir = mkdtempSync(join(tmpdir(), 'wb-hook-test-'))
      try {
        const hookPath = join(ROOT, '.githooks', 'commit-msg')
        const runHook = (msg: string) => {
          const f = join(dir, 'COMMIT_EDITMSG')
          writeFileSync(f, msg, 'utf8')
          return spawnSync('sh', [hookPath, f], { encoding: 'utf8', windowsHide: true })
        }
        expect(runHook('feat(scripts): add mobile quickstart\n').status).toBe(0)
        expect(runHook('WIP random commit message\n').status).not.toBe(0)
        expect(
          runHook('feat(scripts): valid subject\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n').status,
        ).not.toBe(0)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('enforces .gitattributes LF/CRLF line-ending policy', () => {
    const attrsPath = join(ROOT, '.gitattributes')
    expect(existsSync(attrsPath)).toBe(true)
    const attrs = readFileSync(attrsPath, 'utf8')
    expect(attrs).toMatch(/\.githooks\/\*\s+text\s+eol=lf/)
    expect(attrs).toMatch(/\*\.ts\s+text\s+eol=lf/)
    expect(attrs).toMatch(/\*\.mjs\s+text\s+eol=lf/)
    expect(attrs).toMatch(/\*\.yml\s+text\s+eol=lf/)
    expect(attrs).toMatch(/\*\.cmd\s+text\s+eol=crlf/)
  })

  it('preserves real ~/.dsh/task-board/board.sqlite bytes unchanged during isolated diagnostics', async () => {
    const realDb = join(homedir(), '.dsh', 'task-board', 'board.sqlite')
    const before = sha256IfExists(realDb)
    const tempHome = mkdtempSync(join(tmpdir(), 'wb-contract-dsh-'))
    try {
      const report = await runDoctor({
        dshHome: tempHome,
        port: 3080,
        platformOps: {
          listNetworkInterfaces: () => ({}),
          queryNicProfile: async () => ({ category: 'Private' }),
          queryFirewallRules: async () => ({ allowed: true, reason: 'non_windows' }),
        },
      })
      expect(Array.isArray(report.checks)).toBe(true)
    } finally {
      rmSync(tempHome, { recursive: true, force: true })
    }
    const after = sha256IfExists(realDb)
    expect(after).toBe(before)
  })
})
