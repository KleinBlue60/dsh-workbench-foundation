#!/usr/bin/env node
/**
 * Deterministic Architecture & Boundary Gate (`pnpm run check:arch`) for Workbench v2
 *
 * Enforces:
 * 1. All v2 cross-package `archRules` from `.devflow/config.json`
 * 2. Dynamic reverse-dependency ban: packages and nodes cannot import any plugin package
 * 3. Zero TypeScript suppression directives in production code (excluding tests)
 * 4. `maxFileLines <= 800` across `packages/`, `nodes/`, `plugins/`, `scripts/`, and `tests/contracts/`
 * 5. Every workspace package defines both `scripts.build` and `scripts.typecheck`
 * 6. Static ban on top-level `export const inject` in DSH gateway and plugin index entrypoints
 * 7. DSH 0.3.x / 0.4.x plugin manifests (`packages/dsh-gateway` & plugins) comply with manifest rules
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEVFLOW_CFG_PATH = path.join(ROOT, '.devflow', 'config.json')
const cfg = JSON.parse(fs.readFileSync(DEVFLOW_CFG_PATH, 'utf8'))
const MAX_LINES = Number(cfg?.gates?.maxFileLines) || 800
const TS_SUPPRESS_RE = /(?:\/\/|\/\*+)\s*@ts-(?:ignore|expect-error|nocheck)\b/
const TOP_LEVEL_INJECT_RE =
  /^\s*export\s+(?:(?:const|let|var)\s+inject\b|\{[^}]*\binject\b[^}]*\})/m

function globToRegex(glob) {
  let s = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  s = s.replace(/\*\*/g, '___GLOBSTAR___').replace(/\*/g, '[^/]*').replace(/___GLOBSTAR___/g, '.*')
  return new RegExp(`^${s}$`)
}

function walkFiles(relDir, out = []) {
  const absDir = path.join(ROOT, relDir)
  if (!fs.existsSync(absDir)) return out
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (
      ent.name === 'node_modules' ||
      ent.name === 'dist' ||
      ent.name === 'lib' ||
      ent.name === 'target' ||
      ent.name === '__pycache__' ||
      ent.name === '.git' ||
      ent.name === '.vite'
    ) {
      continue
    }
    const relPath = path.posix.join(relDir.replace(/\\/g, '/'), ent.name)
    if (ent.isDirectory()) {
      walkFiles(relPath, out)
    } else if (/\.(ts|tsx|js|mjs|vue|css|py|rs)$/.test(ent.name)) {
      out.push(relPath)
    }
  }
  return out
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function extractImports(source) {
  const cleaned = stripComments(source)
  const specs = []
  const re =
    /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g
  let m
  while ((m = re.exec(cleaned)) !== null) {
    const spec = m[1] || m[2] || m[3]
    if (spec) specs.push(spec)
  }
  return specs
}

function collectPluginPackageNames() {
  const names = []
  const pluginsDir = path.join(ROOT, 'plugins')
  if (!fs.existsSync(pluginsDir)) return names
  for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const pkgPath = path.join(pluginsDir, ent.name, 'package.json')
    if (!fs.existsSync(pkgPath)) continue
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    if (typeof pkg?.name === 'string' && pkg.name.trim()) {
      names.push(pkg.name.trim())
    }
  }
  return names
}

const errors = []
const pluginPkgNames = collectPluginPackageNames()
const allFiles = [
  ...walkFiles('packages'),
  ...walkFiles('nodes'),
  ...walkFiles('plugins'),
  ...walkFiles('scripts'),
  ...walkFiles('tests/contracts'),
]

for (const relFile of allFiles) {
  const absFile = path.join(ROOT, relFile)
  const raw = fs.readFileSync(absFile, 'utf8')
  const lines = raw.split(/\r?\n/)
  const isTest =
    relFile.includes('/test/') ||
    relFile.startsWith('tests/') ||
    /\.(spec|test)\.(ts|tsx|js|mjs)$/.test(relFile)

  if (lines.length > MAX_LINES) {
    errors.push(
      `[max-file-lines] ${relFile} has ${lines.length} lines (limit: ${MAX_LINES}). Split responsibilities into focused modules <= ${MAX_LINES} lines.`,
    )
  }

  const isJsTs = /\.(ts|tsx|js|mjs|vue)$/.test(relFile)
  if (!isTest && isJsTs) {
    lines.forEach((line, idx) => {
      if (TS_SUPPRESS_RE.test(line)) {
        errors.push(
          `[no-ts-suppression] ${relFile}:${idx + 1} uses TypeScript error suppression. Fix the underlying type contract instead.`,
        )
      }
    })
  }

  if (!isJsTs) continue
  const specs = extractImports(raw)
  for (const rule of cfg.archRules || []) {
    if (!globToRegex(rule.from).test(relFile)) continue
    for (const spec of specs) {
      for (const forbid of rule.forbidImports || []) {
        const re = globToRegex(forbid)
        const matched =
          re.test(spec) || (forbid.endsWith('/*') && spec.startsWith(forbid.slice(0, -1)))
        if (matched) {
          errors.push(
            `[arch-rule:${rule.id}] ${relFile} imports forbidden "${spec}" (violates "${forbid}"). ${rule.description}`,
          )
        }
      }
    }
  }

  // Dynamic reverse-dependency ban: packages/* and nodes/* must not import any plugins/* package
  if (/^(?:packages|nodes)\/[^/]+\/src\//.test(relFile)) {
    for (const spec of specs) {
      for (const pluginName of pluginPkgNames) {
        if (spec === pluginName || spec.startsWith(`${pluginName}/`)) {
          errors.push(
            `[no-plugin-reverse-dep] ${relFile} imports plugin package "${spec}" (from plugins/*). Base packages and device nodes must never depend on plugins.`,
          )
        }
      }
    }
  }
}

// Static ban on top-level `export const inject` in DSH plugin entrypoints
const dshEntryFiles = ['packages/dsh-gateway/src/index.ts']
const pluginsDir = path.join(ROOT, 'plugins')
if (fs.existsSync(pluginsDir)) {
  for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const relEntry = `plugins/${ent.name}/src/index.ts`
    if (fs.existsSync(path.join(ROOT, relEntry))) dshEntryFiles.push(relEntry)
  }
}
for (const relEntry of dshEntryFiles) {
  const absEntry = path.join(ROOT, relEntry)
  if (!fs.existsSync(absEntry)) continue
  const cleaned = stripComments(fs.readFileSync(absEntry, 'utf8'))
  if (TOP_LEVEL_INJECT_RE.test(cleaned)) {
    errors.push(
      `[no-top-level-inject] ${relEntry} must not export top-level "inject"; use lazy ctx.inject(..., subCtx => ...) with subCtx.effect cleanup.`,
    )
  }
}

// Workspace build & typecheck script coverage check
for (const group of ['packages', 'nodes', 'plugins']) {
  const groupDir = path.join(ROOT, group)
  if (!fs.existsSync(groupDir)) continue
  for (const ent of fs.readdirSync(groupDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const pkgJsonPath = path.join(groupDir, ent.name, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    if (!pkgJson?.scripts?.build) {
      errors.push(
        `[workspace-build-coverage] ${group}/${ent.name}/package.json is missing "scripts.build".`,
      )
    }
    if (!pkgJson?.scripts?.typecheck) {
      errors.push(
        `[workspace-typecheck-coverage] ${group}/${ent.name}/package.json is missing "scripts.typecheck".`,
      )
    }
  }
}

// DSH 0.3.x / 0.4.x plugin manifest check for packages/dsh-gateway and all plugins/*
function validateDshManifest(relPkgDir) {
  const pkgPath = path.join(ROOT, relPkgDir, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    errors.push(`[dsh-manifest] ${relPkgDir}/package.json is missing.`)
    return
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const dshEngine = pkg?.engines?.dsh
  const validDshEngineRe =
    /^\^(?:0\.3\.0-rc\.1|0\.4\.0(?:-[0-9A-Za-z.-]+)?)(?:\s*\|\|\s*\^0\.4\.0(?:-[0-9A-Za-z.-]+)?)?$/
  if (typeof dshEngine !== 'string' || !validDshEngineRe.test(dshEngine)) {
    errors.push(
      `[dsh-manifest] ${relPkgDir} engines.dsh must match "^0.3.0-rc.1" (optionally "|| ^0.4.0*"), got "${dshEngine}".`,
    )
  }
  const deps = pkg?.dependencies
  if (!deps || typeof deps !== 'object' || Object.keys(deps).length > 0) {
    errors.push(
      `[dsh-manifest] ${relPkgDir} dependencies must be {} (bundle workspace deps via esbuild).`,
    )
  }
  const optDeps = pkg?.optionalDependencies
  if (optDeps && typeof optDeps === 'object') {
    for (const [depName, spec] of Object.entries(optDeps)) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) {
        errors.push(
          `[dsh-manifest] ${relPkgDir} optionalDependencies["${depName}"] must not use "${spec}" (breaks external DSH installs; use optional peerDependencies + devDependencies instead).`,
        )
      }
    }
  }
  const peerDeps = pkg?.peerDependencies
  if (peerDeps && typeof peerDeps === 'object') {
    const peerMeta = pkg?.peerDependenciesMeta || {}
    for (const peerName of Object.keys(peerDeps)) {
      if (peerName === '@deepseek-ai/cordis') {
        errors.push(
          `[dsh-manifest] ${relPkgDir} must not declare "@deepseek-ai/cordis" in peerDependencies.`,
        )
      }
      if (peerMeta?.[peerName]?.optional !== true) {
        errors.push(
          `[dsh-manifest] ${relPkgDir} peerDependencies["${peerName}"] must be marked optional: true in peerDependenciesMeta.`,
        )
      }
    }
  }
}

validateDshManifest('packages/dsh-gateway')

if (fs.existsSync(pluginsDir)) {
  for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    validateDshManifest(`plugins/${ent.name}`)
  }
}

if (errors.length > 0) {
  console.error(`\n❌ Architecture & boundary check failed with ${errors.length} violation(s):\n`)
  for (const err of errors) {
    console.error(`  • ${err}`)
  }
  console.error('')
  process.exit(1)
}

console.log(
  `✅ Architecture check passed (${allFiles.length} files, ${cfg.archRules.length} archRules, ${pluginPkgNames.length} plugin(s), DSH 0.3.x/0.4.x manifest valid, maxFileLines <= ${MAX_LINES}).`,
)
