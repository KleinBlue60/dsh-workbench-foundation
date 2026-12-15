#!/usr/bin/env node
/**
 * DSH Workbench Foundation — DSH Host Plugin Packaging & Setup Helper
 * Usage: node scripts/dsh-plugin-setup.mjs [verify|status|install|uninstall] [--dry-run|--apply] [--dsh-home <path>] [--profile <names>] [--json]
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG_NAME = '@workbench/dsh-bridge'
const PLUGIN_ID = 'workbench-dsh-bridge'
const DEFAULT_PROFILES = ['desktop', 'web']
const BLOCK_START = '# >>> workbench-dsh-bridge >>>'
const BLOCK_END = '# <<< workbench-dsh-bridge <<<'
const REQUIRED_ARTIFACTS = [
  'packages/kernel/dist/cli.js',
  'packages/web/dist/index.html',
  'plugins/harness-compare/dist/server/index.js',
  'plugins/harness-compare/dist/client/index.js',
]

const normCmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
const sameRealPath = (a, b) => {
  try {
    return normCmp(fs.realpathSync(a)) === normCmp(fs.realpathSync(b))
  } catch {
    return normCmp(a) === normCmp(b)
  }
}

export function checkNodeRuntime(versionStr = process.versions.node) {
  const [, ma = 0, mi = 0, pa = 0] = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(versionStr || '')) || []
  const [major, minor, patch] = [Number(ma), Number(mi), Number(pa)]
  const ok = major >= 22
  const dsh023Compatible =
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) ||
    major > 26
  const note = !ok
    ? `Node >= 22.0.0 is required for node:sqlite (found ${versionStr})`
    : dsh023Compatible
      ? `Node ${versionStr} satisfies workbench (>=22) and DSH v0.2.3+ / v0.3.0+ (^24.22.3 || >=26.13.1)`
      : `Node ${versionStr} satisfies workbench (>=22); note DSH v0.2.3+ / v0.3.0+ requires ^24.22.3 || >=26.13.1`
  return { version: String(versionStr), major, ok, dsh023Compatible, note }
}

function resolvePatternExists(baseDir, relPattern) {
  const cleaned = String(relPattern).replace(/^\.\//, '')
  if (!cleaned.includes('*')) return fs.existsSync(path.join(baseDir, cleaned))
  const idx = cleaned.lastIndexOf('/')
  const absDir = path.join(baseDir, idx >= 0 ? cleaned.slice(0, idx) : '')
  if (!fs.existsSync(absDir)) return false
  const filePat = idx >= 0 ? cleaned.slice(idx + 1) : cleaned
  const regex = new RegExp(`^${filePat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
  return fs.readdirSync(absDir).some((name) => regex.test(name))
}

export function verifyRelease({ rootDir = DEFAULT_ROOT, nodeVersion = process.versions.node } = {}) {
  const checks = []
  const push = (id, ok, detail, severity = 'error') => checks.push({ id, ok, detail, severity })
  const rt = checkNodeRuntime(nodeVersion)
  push('runtime:node', rt.ok, rt.note, 'error')
  if (rt.ok && !rt.dsh023Compatible) {
    push('runtime:dsh-v0.2.3-note', true, 'DSH v0.2.3+ / v0.3.0+ upstream requires Node ^24.22.3 || >=26.13.1 (DSH v0.2.2-rc.5 runs on Node 22+)', 'info')
  }

  for (const rel of REQUIRED_ARTIFACTS) {
    const abs = path.join(rootDir, rel)
    const exists = fs.existsSync(abs) && fs.statSync(abs).size > 0
    push(`artifact:${rel}`, exists, exists ? `Found ${rel}` : `Missing build artifact: ${rel} (run "pnpm run build")`)
  }

  const bridgeDir = path.join(rootDir, 'packages', 'dsh-bridge')
  const pkgPath = path.join(bridgeDir, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    push('bridge:package.json', false, 'Missing packages/dsh-bridge/package.json')
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      const metaOk = pkg.name === PKG_NAME && pkg.type === 'module'
      push('bridge:meta', metaOk, metaOk ? `${PKG_NAME}@${pkg.version} (ESM)` : 'Invalid name/type in packages/dsh-bridge/package.json')

      const exportsObj = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {}
      const missingExports = Object.entries(exportsObj)
        .filter(([, target]) => typeof target !== 'string' || !resolvePatternExists(bridgeDir, target))
        .map(([k, v]) => `${k} -> ${v}`)
      push('bridge:exports', missingExports.length === 0 && Object.keys(exportsObj).length > 0, missingExports.length === 0 ? `All ${Object.keys(exportsObj).length} package exports resolved` : `Unresolved exports: ${missingExports.join(', ')}`)

      const filesArr = Array.isArray(pkg.files) ? pkg.files : []
      const missingFiles = filesArr.filter((f) => !resolvePatternExists(bridgeDir, f))
      push('bridge:files', missingFiles.length === 0 && filesArr.length > 0, missingFiles.length === 0 ? `All ${filesArr.length} package files entries resolved` : `Missing files entries: ${missingFiles.join(', ')}`)

      const dshPatchRel = pkg.dsh?.bundle?.patch
      const manifestVer = pkg.dsh?.manifestVersion
      const enginesDsh = pkg.engines?.dsh
      const dshMetaOk =
        typeof dshPatchRel === 'string' &&
        resolvePatternExists(bridgeDir, dshPatchRel) &&
        pkg.dsh?.client?.platform === 'web' &&
        (manifestVer === undefined || manifestVer === 1) &&
        (enginesDsh === undefined || (typeof enginesDsh === 'string' && enginesDsh.trim().length > 0))
      push(
        'bridge:dsh-manifest',
        dshMetaOk,
        dshMetaOk
          ? `dsh.bundle.patch=${dshPatchRel}, client.platform=web${manifestVer !== undefined ? `, manifestVersion=${manifestVer}` : ''}${enginesDsh ? `, engines.dsh=${enginesDsh}` : ''}`
          : 'Invalid dsh.bundle/client/engines metadata in package.json',
      )
    } catch (err) {
      push('bridge:package.json', false, `Invalid JSON: ${err.message}`)
    }
  }

  const patchPath = path.join(bridgeDir, 'cordis.patch.yml')
  if (!fs.existsSync(patchPath)) {
    push('bridge:cordis.patch.yml', false, 'Missing packages/dsh-bridge/cordis.patch.yml')
  } else {
    const raw = fs.readFileSync(patchPath, 'utf8')
    const patchOk =
      /(^|\n)\s*-\s*insert\s*:/.test(raw) &&
      new RegExp(`\\bid:\\s*['"]?${PLUGIN_ID}['"]?`).test(raw) &&
      /\bname:\s*['"]?@workbench\/dsh-bridge['"]?/.test(raw) &&
      /\bport:\s*\d+/.test(raw)
    push('bridge:cordis.patch.yml', patchOk, patchOk ? `cordis.patch.yml valid (id=${PLUGIN_ID}, name=${PKG_NAME})` : 'cordis.patch.yml missing required insert/id/name/port fields')
  }

  return { ok: checks.every((c) => c.ok || c.severity !== 'error'), rootDir, node: rt, checks }
}

export function resolveDshHome(cliDshHome, env = process.env) {
  if (cliDshHome) return path.resolve(cliDshHome)
  if (env.DSH_HOME?.trim()) return path.resolve(env.DSH_HOME.trim())
  return path.join(os.homedir(), '.dsh')
}

function detectTargets(dshHome, explicitProfiles = []) {
  const profilesDir = path.join(dshHome, 'profiles')
  if (explicitProfiles.length > 0) {
    return { layout: 'profiles', targets: explicitProfiles.map((name) => ({ name, dir: path.join(profilesDir, name) })) }
  }
  if (fs.existsSync(profilesDir) && fs.statSync(profilesDir).isDirectory()) {
    const existing = DEFAULT_PROFILES.filter((p) => fs.existsSync(path.join(profilesDir, p)))
    const names = existing.length > 0 ? existing : DEFAULT_PROFILES
    return { layout: 'profiles', targets: names.map((name) => ({ name, dir: path.join(profilesDir, name) })) }
  }
  return { layout: 'flat', targets: [{ name: 'default', dir: dshHome }] }
}

function inspectLink(targetDir, bridgeDir) {
  const linkPath = path.join(targetDir, 'node_modules', '@workbench', 'dsh-bridge')
  try {
    const isLink = fs.lstatSync(linkPath).isSymbolicLink()
    const target = isLink ? fs.readlinkSync(linkPath) : linkPath
    return { path: linkPath, exists: true, isLink, target, matchesRepo: sameRealPath(linkPath, bridgeDir) }
  } catch {
    return { path: linkPath, exists: false, isLink: false, target: null, matchesRepo: false }
  }
}

function inspectPatchYaml(targetDir) {
  const patchPath = path.join(targetDir, 'cordis.patch.yml')
  if (!fs.existsSync(patchPath)) {
    return { path: patchPath, exists: false, hasManagedBlock: false, hasBridgeEntry: false, disabled: false }
  }
  const raw = fs.readFileSync(patchPath, 'utf8')
  return {
    path: patchPath,
    exists: true,
    hasManagedBlock: raw.includes(BLOCK_START) && raw.includes(BLOCK_END),
    hasBridgeEntry: new RegExp(`\\bid:\\s*['"]?${PLUGIN_ID}['"]?`).test(raw) || raw.includes(PKG_NAME),
    disabled: new RegExp(`id:\\s*['"]?${PLUGIN_ID}['"]?[\\s\\S]{0,120}\\bdisabled:\\s*true`).test(raw),
  }
}

function inspectProfilePkg(targetDir, bridgeDir) {
  const pkgPath = path.join(targetDir, 'package.json')
  if (!fs.existsSync(pkgPath)) return { path: pkgPath, exists: false, depSpec: null, depMatchesRepo: false, inBundles: false }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    const depSpec = typeof pkg?.dependencies?.[PKG_NAME] === 'string' ? pkg.dependencies[PKG_NAME] : null
    const linkedPath = depSpec && /^(link|file):/i.test(depSpec) ? depSpec.replace(/^(link|file):/i, '') : null
    const depMatchesRepo = linkedPath ? sameRealPath(path.resolve(targetDir, linkedPath), bridgeDir) : false
    const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
    return { path: pkgPath, exists: true, depSpec, depMatchesRepo, inBundles: bundles.includes(PKG_NAME) }
  } catch {
    return { path: pkgPath, exists: true, depSpec: null, depMatchesRepo: false, inBundles: false, parseError: true }
  }
}

export function getDshStatus({ rootDir = DEFAULT_ROOT, dshHome = resolveDshHome(), profiles = [] } = {}) {
  const bridgeDir = path.join(rootDir, 'packages', 'dsh-bridge')
  const { layout, targets } = detectTargets(dshHome, profiles)
  const items = targets.map(({ name, dir }) => {
    const link = inspectLink(dir, bridgeDir)
    const patch = inspectPatchYaml(dir)
    const pkg = inspectProfilePkg(dir, bridgeDir)
    const configured = layout === 'profiles' ? (pkg.depMatchesRepo && pkg.inBundles) || patch.hasBridgeEntry : patch.hasBridgeEntry || (pkg.depMatchesRepo && pkg.inBundles)
    const state = link.matchesRepo && configured ? 'installed' : link.exists || configured ? 'partial' : 'not-installed'
    return { profile: name, dir, state, link, patch, packageJson: pkg }
  })
  return { dshHome, homeExists: fs.existsSync(dshHome), layout, bridgeDir, targets: items }
}

function buildManagedPatchBlock(bridgeDir) {
  const body = fs
    .readFileSync(path.join(bridgeDir, 'cordis.patch.yml'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
    .trim()
  return `${BLOCK_START}\n${body}\n${BLOCK_END}\n`
}

function stripManagedPatchBlock(raw) {
  const re = new RegExp(`(?:\\r?\\n)?${BLOCK_START}[\\s\\S]*?${BLOCK_END}(?:\\r?\\n)?`, 'g')
  return raw.replace(re, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function removeSymlinkOrJunction(linkPath) {
  if (!fs.lstatSync(linkPath).isSymbolicLink()) throw new Error(`Refusing to remove non-symlink path: ${linkPath}`)
  try {
    fs.unlinkSync(linkPath)
  } catch {
    fs.rmdirSync(linkPath)
  }
  const scopeDir = path.dirname(linkPath)
  try {
    if (fs.readdirSync(scopeDir).length === 0) fs.rmdirSync(scopeDir)
  } catch {}
}

function applyLink(targetDir, bridgeDir, apply) {
  const link = inspectLink(targetDir, bridgeDir)
  if (link.exists && link.matchesRepo) return { action: 'link', status: 'unchanged', path: link.path, detail: 'Already linked to this workspace' }
  if (link.exists && !link.isLink) throw new Error(`Refusing to overwrite non-symlink path: ${link.path}`)
  if (apply) {
    if (link.exists) removeSymlinkOrJunction(link.path)
    fs.mkdirSync(path.dirname(link.path), { recursive: true })
    fs.symlinkSync(bridgeDir, link.path, process.platform === 'win32' ? 'junction' : 'dir')
  }
  return { action: 'link', status: apply ? 'applied' : 'planned', path: link.path, detail: `${link.exists ? 'Re-link' : 'Link'} ${link.path} -> ${bridgeDir}` }
}

function applyProfilePackageJson(targetDir, profileName, bridgeDir, apply) {
  const pkgPath = path.join(targetDir, 'package.json')
  const linkSpec = `link:${bridgeDir.replace(/\\/g, '/')}`
  const cur = inspectProfilePkg(targetDir, bridgeDir)
  if (cur.exists && cur.depMatchesRepo && cur.inBundles) {
    return { action: 'package.json', status: 'unchanged', path: pkgPath, detail: `${PKG_NAME} already registered in profile package.json` }
  }
  if (apply) {
    fs.mkdirSync(targetDir, { recursive: true })
    const pkg = cur.exists ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { name: `dsh-profile-${profileName}`, private: true }
    pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
    pkg.dependencies[PKG_NAME] = linkSpec
    pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
    pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {}
    const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
    if (!bundles.includes(PKG_NAME)) bundles.push(PKG_NAME)
    pkg.dsh.profile.bundles = bundles
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  }
  return { action: 'package.json', status: apply ? 'applied' : 'planned', path: pkgPath, detail: `Register ${PKG_NAME} (${linkSpec}) in dependencies & dsh.profile.bundles` }
}

function applyFlatCordisPatch(targetDir, bridgeDir, apply) {
  const patch = inspectPatchYaml(targetDir)
  if (patch.hasManagedBlock || patch.hasBridgeEntry) {
    return { action: 'cordis.patch.yml', status: 'unchanged', path: patch.path, detail: `${PLUGIN_ID} already present in cordis.patch.yml` }
  }
  if (apply) {
    fs.mkdirSync(targetDir, { recursive: true })
    const prev = patch.exists ? fs.readFileSync(patch.path, 'utf8').trimEnd() : ''
    const block = buildManagedPatchBlock(bridgeDir)
    fs.writeFileSync(patch.path, prev ? `${prev}\n\n${block}` : block, 'utf8')
  }
  return { action: 'cordis.patch.yml', status: apply ? 'applied' : 'planned', path: patch.path, detail: `Append managed ${PLUGIN_ID} block to cordis.patch.yml` }
}

export function installPlugin({ rootDir = DEFAULT_ROOT, dshHome = resolveDshHome(), profiles = [], apply = false } = {}) {
  const bridgeDir = path.join(rootDir, 'packages', 'dsh-bridge')
  const { layout, targets } = detectTargets(dshHome, profiles)
  const operations = []
  for (const { name, dir } of targets) {
    operations.push({ profile: name, ...applyLink(dir, bridgeDir, apply) })
    operations.push({
      profile: name,
      ...(layout === 'profiles' ? applyProfilePackageJson(dir, name, bridgeDir, apply) : applyFlatCordisPatch(dir, bridgeDir, apply)),
    })
  }
  return { ok: true, mode: apply ? 'apply' : 'dry-run', dshHome, layout, operations }
}

export function uninstallPlugin({ rootDir = DEFAULT_ROOT, dshHome = resolveDshHome(), profiles = [], apply = false } = {}) {
  const bridgeDir = path.join(rootDir, 'packages', 'dsh-bridge')
  const { layout, targets } = detectTargets(dshHome, profiles)
  const operations = []
  for (const { name, dir } of targets) {
    const link = inspectLink(dir, bridgeDir)
    if (link.exists) {
      if (apply) removeSymlinkOrJunction(link.path)
      operations.push({ profile: name, action: 'unlink', status: apply ? 'applied' : 'planned', path: link.path, detail: `Remove link ${link.path}` })
    } else {
      operations.push({ profile: name, action: 'unlink', status: 'unchanged', path: link.path, detail: 'Link not present' })
    }
    const pkgInfo = inspectProfilePkg(dir, bridgeDir)
    if (pkgInfo.exists && (pkgInfo.depSpec !== null || pkgInfo.inBundles)) {
      if (apply) {
        const pkg = JSON.parse(fs.readFileSync(pkgInfo.path, 'utf8'))
        if (pkg.dependencies && PKG_NAME in pkg.dependencies) delete pkg.dependencies[PKG_NAME]
        if (Array.isArray(pkg?.dsh?.profile?.bundles)) pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== PKG_NAME)
        fs.writeFileSync(pkgInfo.path, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
      }
      operations.push({ profile: name, action: 'package.json', status: apply ? 'applied' : 'planned', path: pkgInfo.path, detail: `Remove ${PKG_NAME} from package.json` })
    }
    const patch = inspectPatchYaml(dir)
    if (patch.hasManagedBlock) {
      if (apply) {
        const cleaned = stripManagedPatchBlock(fs.readFileSync(patch.path, 'utf8'))
        fs.writeFileSync(patch.path, cleaned ? `${cleaned}\n` : '', 'utf8')
      }
      operations.push({ profile: name, action: 'cordis.patch.yml', status: apply ? 'applied' : 'planned', path: patch.path, detail: `Remove managed ${PLUGIN_ID} block from cordis.patch.yml` })
    }
  }
  return { ok: true, mode: apply ? 'apply' : 'dry-run', dshHome, layout, operations }
}

function parseCliArgs(argv) {
  let command = 'status', dryRunFlag = false, applyFlag = false, dshHome = '', rootDir = DEFAULT_ROOT, json = false, help = false
  const profiles = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') help = true
    else if (arg === '--dry-run') dryRunFlag = true
    else if (arg === '--apply') applyFlag = true
    else if (arg === '--json') json = true
    else if (arg === '--dsh-home' && argv[i + 1]) dshHome = argv[++i]
    else if (arg.startsWith('--dsh-home=')) dshHome = arg.slice(11)
    else if (arg === '--root' && argv[i + 1]) rootDir = path.resolve(argv[++i])
    else if (arg === '--profile' && argv[i + 1]) profiles.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean))
    else if (arg.startsWith('--profile=')) profiles.push(...arg.slice(10).split(',').map((s) => s.trim()).filter(Boolean))
    else if (!arg.startsWith('-')) command = arg
  }
  return { command, apply: applyFlag && !dryRunFlag, dshHome: resolveDshHome(dshHome || undefined), rootDir, profiles, json, help }
}

function printHuman(command, result) {
  if (command === 'verify') {
    console.log(`\nDSH Workbench Release Verification (${result.ok ? 'PASS' : 'FAIL'})`)
    for (const c of result.checks) console.log(`  ${c.severity === 'info' ? 'ℹ️' : c.ok ? '✅' : '❌'} [${c.id}] ${c.detail}`)
    console.log('')
    return
  }
  if (command === 'status') {
    console.log(`\nDSH Home: ${result.dshHome} (${result.homeExists ? `layout=${result.layout}` : 'not found'})`)
    for (const t of result.targets) {
      const icon = t.state === 'installed' ? '✅' : t.state === 'partial' ? '⚠️' : '⬜'
      const pkgText = t.packageJson.exists ? `pkg=${t.packageJson.depMatchesRepo && t.packageJson.inBundles ? 'bundle-ok' : 'unregistered'}` : 'pkg=none'
      const patchText = t.patch.exists ? `cordis.patch.yml=${t.patch.hasBridgeEntry ? (t.patch.disabled ? 'disabled' : 'configured') : 'no-override'}` : 'cordis.patch.yml=none'
      console.log(`  ${icon} [${t.profile}] ${t.state} | link=${t.link.matchesRepo ? 'ok' : t.link.exists ? 'mismatch' : 'missing'} | ${pkgText} | ${patchText}`)
    }
    console.log('')
    return
  }
  console.log(`\nDSH Plugin ${command} (${result.mode}) — home=${result.dshHome} (layout=${result.layout})`)
  for (const op of result.operations) console.log(`  • [${op.profile}] (${op.status}) ${op.action}: ${op.detail}`)
  if (result.mode === 'dry-run' && result.operations.some((o) => o.status === 'planned')) {
    console.log('\nPreview only (no files modified). Re-run with --apply to execute.')
  }
  console.log('')
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help || !['verify', 'status', 'install', 'uninstall'].includes(opts.command)) {
    console.log('Usage: node scripts/dsh-plugin-setup.mjs [verify|status|install|uninstall] [--dry-run|--apply] [--dsh-home <path>] [--profile <names>] [--json]')
    process.exit(opts.help ? 0 : 1)
  }
  const result =
    opts.command === 'verify'
      ? verifyRelease({ rootDir: opts.rootDir })
      : opts.command === 'status'
        ? getDshStatus({ rootDir: opts.rootDir, dshHome: opts.dshHome, profiles: opts.profiles })
        : opts.command === 'install'
          ? installPlugin({ rootDir: opts.rootDir, dshHome: opts.dshHome, profiles: opts.profiles, apply: opts.apply })
          : uninstallPlugin({ rootDir: opts.rootDir, dshHome: opts.dshHome, profiles: opts.profiles, apply: opts.apply })

  if (opts.json) console.log(JSON.stringify(result, null, 2))
  else printHuman(opts.command, result)
  if (opts.command === 'verify' && !result.ok) process.exit(1)
}

if (process.argv[1] && normCmp(fileURLToPath(import.meta.url)) === normCmp(process.argv[1])) main()
