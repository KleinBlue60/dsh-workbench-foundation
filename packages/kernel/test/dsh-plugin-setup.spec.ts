import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')
const SCRIPT_PATH = join(WORKSPACE_ROOT, 'scripts', 'dsh-plugin-setup.mjs')
const setupMod = await import(pathToFileURL(SCRIPT_PATH).href)

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runCli(args: string[]): { status: number; stdout: string } {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stdout }
  } catch (err: any) {
    return { status: Number(err?.status ?? 1), stdout: String(err?.stdout ?? '') }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe('scripts/dsh-plugin-setup.mjs', () => {
  it('verify checks build artifacts, runtime, package exports/files, and cordis.patch.yml', () => {
    const res = setupMod.verifyRelease({ rootDir: WORKSPACE_ROOT })
    expect(res.ok).toBe(true)
    expect(res.node.ok).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'artifact:packages/kernel/dist/cli.js' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'artifact:packages/web/dist/index.html' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'artifact:plugins/harness-compare/dist/server/index.js' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'artifact:plugins/harness-compare/dist/client/index.js' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'bridge:exports' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'bridge:files' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'bridge:dsh-manifest' && c.ok)).toBe(true)
    expect(res.checks.some((c: any) => c.id === 'bridge:cordis.patch.yml' && c.ok)).toBe(true)

    // Node version matrix checks (DSH v0.2.3+ note)
    expect(setupMod.checkNodeRuntime('20.18.0').ok).toBe(false)
    expect(setupMod.checkNodeRuntime('22.23.2')).toMatchObject({ ok: true, dsh023Compatible: false })
    expect(setupMod.checkNodeRuntime('24.22.3')).toMatchObject({ ok: true, dsh023Compatible: true })
    expect(setupMod.checkNodeRuntime('26.13.1')).toMatchObject({ ok: true, dsh023Compatible: true })

    // Missing artifacts root fails verify cleanly
    const emptyRoot = makeTempDir('wb-empty-root-')
    const bad = setupMod.verifyRelease({ rootDir: emptyRoot })
    expect(bad.ok).toBe(false)
    expect(bad.checks.filter((c: any) => !c.ok).length).toBeGreaterThanOrEqual(4)
  })

  it('flat DSH home: status -> install --dry-run -> install --apply -> idempotent re-install -> uninstall --apply', () => {
    const dshHome = makeTempDir('wb-dsh-flat-')
    const userYaml = '# existing user config\n- id: ui-theme\n  config:\n    preference: system\n'
    const patchPath = join(dshHome, 'cordis.patch.yml')
    writeFileSync(patchPath, userYaml, 'utf8')

    // 1. Initial status
    const st0 = setupMod.getDshStatus({ rootDir: WORKSPACE_ROOT, dshHome })
    expect(st0.layout).toBe('flat')
    expect(st0.targets[0].state).toBe('not-installed')
    expect(st0.targets[0].link.exists).toBe(false)
    expect(st0.targets[0].patch.hasBridgeEntry).toBe(false)

    // 2. Dry-run preview must not mutate disk
    const dry = setupMod.installPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: false })
    expect(dry.mode).toBe('dry-run')
    expect(dry.operations.every((op: any) => op.status === 'planned')).toBe(true)
    expect(readFileSync(patchPath, 'utf8')).toBe(userYaml)
    expect(existsSync(join(dshHome, 'node_modules'))).toBe(false)

    // 3. Apply install
    const applied = setupMod.installPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: true })
    expect(applied.mode).toBe('apply')
    expect(applied.operations.every((op: any) => op.status === 'applied')).toBe(true)

    const linkPath = join(dshHome, 'node_modules', '@workbench', 'dsh-bridge')
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    const afterPatch = readFileSync(patchPath, 'utf8')
    expect(afterPatch).toContain('ui-theme')
    expect(afterPatch).toContain('# >>> workbench-dsh-bridge >>>')
    expect(afterPatch).toContain("name: '@workbench/dsh-bridge'")

    const st1 = setupMod.getDshStatus({ rootDir: WORKSPACE_ROOT, dshHome })
    expect(st1.targets[0].state).toBe('installed')
    expect(st1.targets[0].link.matchesRepo).toBe(true)
    expect(st1.targets[0].patch.hasManagedBlock).toBe(true)

    // 4. Idempotent re-install
    const rerun = setupMod.installPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: true })
    expect(rerun.operations.every((op: any) => op.status === 'unchanged')).toBe(true)
    expect(readFileSync(patchPath, 'utf8')).toBe(afterPatch)

    // 5. Uninstall dry-run leaves everything intact
    const unDry = setupMod.uninstallPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: false })
    expect(unDry.mode).toBe('dry-run')
    expect(existsSync(linkPath)).toBe(true)

    // 6. Uninstall apply removes link and managed block while preserving user YAML
    const unApply = setupMod.uninstallPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: true })
    expect(unApply.mode).toBe('apply')
    expect(existsSync(linkPath)).toBe(false)
    const finalPatch = readFileSync(patchPath, 'utf8')
    expect(finalPatch).toContain('ui-theme')
    expect(finalPatch).not.toContain('workbench-dsh-bridge')

    const st2 = setupMod.getDshStatus({ rootDir: WORKSPACE_ROOT, dshHome })
    expect(st2.targets[0].state).toBe('not-installed')
  })

  it('DSH v0.2 profiles layout: safely wires/unwires desktop & web profiles idempotently', () => {
    const dshHome = makeTempDir('wb-dsh-profiles-')
    for (const profile of ['desktop', 'web']) {
      const pDir = join(dshHome, 'profiles', profile)
      mkdirSync(pDir, { recursive: true })
      writeFileSync(
        join(pDir, 'package.json'),
        JSON.stringify(
          {
            name: `dsh-profile-${profile}`,
            private: true,
            dependencies: { 'other-plugin': '^1.0.0' },
            dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'other-plugin'] } },
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
      writeFileSync(join(pDir, 'cordis.patch.yml'), '- id: ui-theme\n  config:\n    preference: system\n', 'utf8')
    }

    const st0 = setupMod.getDshStatus({ rootDir: WORKSPACE_ROOT, dshHome })
    expect(st0.layout).toBe('profiles')
    expect(st0.targets.map((t: any) => t.profile)).toEqual(['desktop', 'web'])
    expect(st0.targets.every((t: any) => t.state === 'not-installed')).toBe(true)

    // Dry-run leaves profile package.json untouched
    setupMod.installPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: false })
    expect(JSON.parse(readFileSync(join(dshHome, 'profiles', 'desktop', 'package.json'), 'utf8')).dependencies['@workbench/dsh-bridge']).toBeUndefined()

    // Apply install
    const inst = setupMod.installPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: true })
    expect(inst.operations.every((op: any) => op.status === 'applied')).toBe(true)

    for (const profile of ['desktop', 'web']) {
      const pkg = JSON.parse(readFileSync(join(dshHome, 'profiles', profile, 'package.json'), 'utf8'))
      expect(pkg.dependencies['other-plugin']).toBe('^1.0.0')
      expect(pkg.dependencies['@workbench/dsh-bridge']).toMatch(/^link:/)
      expect(pkg.dsh.profile.bundles).toContain('@workbench/dsh-bridge')
      expect(pkg.dsh.profile.bundles).toContain('other-plugin')
      expect(lstatSync(join(dshHome, 'profiles', profile, 'node_modules', '@workbench', 'dsh-bridge')).isSymbolicLink()).toBe(true)
    }

    expect(setupMod.getDshStatus({ rootDir: WORKSPACE_ROOT, dshHome }).targets.every((t: any) => t.state === 'installed')).toBe(true)

    // Idempotent re-install
    const inst2 = setupMod.installPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: true })
    expect(inst2.operations.every((op: any) => op.status === 'unchanged')).toBe(true)

    // Uninstall preserves other dependencies and bundles
    setupMod.uninstallPlugin({ rootDir: WORKSPACE_ROOT, dshHome, apply: true })
    for (const profile of ['desktop', 'web']) {
      const pkg = JSON.parse(readFileSync(join(dshHome, 'profiles', profile, 'package.json'), 'utf8'))
      expect(pkg.dependencies['other-plugin']).toBe('^1.0.0')
      expect(pkg.dependencies['@workbench/dsh-bridge']).toBeUndefined()
      expect(pkg.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', 'other-plugin'])
      expect(existsSync(join(dshHome, 'profiles', profile, 'node_modules', '@workbench', 'dsh-bridge'))).toBe(false)
    }
    expect(setupMod.getDshStatus({ rootDir: WORKSPACE_ROOT, dshHome }).targets.every((t: any) => t.state === 'not-installed')).toBe(true)
  })

  it('CLI entrypoint executes verify/status/install/uninstall with --json and --dry-run safety', () => {
    const vRes = runCli(['verify', '--json'])
    expect(vRes.status).toBe(0)
    expect(JSON.parse(vRes.stdout).ok).toBe(true)

    const dshHome = makeTempDir('wb-dsh-cli-')
    const dryRes = runCli(['install', '--dry-run', '--apply', '--dsh-home', dshHome, '--json'])
    expect(dryRes.status).toBe(0)
    // --dry-run overrides --apply (fail-safe)
    expect(JSON.parse(dryRes.stdout).mode).toBe('dry-run')
    expect(existsSync(join(dshHome, 'cordis.patch.yml'))).toBe(false)

    const applyRes = runCli(['install', '--apply', '--dsh-home', dshHome, '--json'])
    expect(applyRes.status).toBe(0)
    expect(JSON.parse(applyRes.stdout).mode).toBe('apply')

    const stRes = runCli(['status', '--dsh-home', dshHome, '--json'])
    expect(stRes.status).toBe(0)
    expect(JSON.parse(stRes.stdout).targets[0].state).toBe('installed')

    const unRes = runCli(['uninstall', '--apply', '--dsh-home', dshHome, '--json'])
    expect(unRes.status).toBe(0)
    expect(JSON.parse(runCli(['status', '--dsh-home', dshHome, '--json']).stdout).targets[0].state).toBe('not-installed')
  })
})
