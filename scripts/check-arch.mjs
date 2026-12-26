#!/usr/bin/env node
/**
 * Deterministic Architecture & Boundary Gate (`pnpm run check:arch`) for Workbench v2
 *
 * Enforces:
 * 1. All v2 cross-package `archRules` from `.devflow/config.json`
 * 2. Zero TypeScript suppression comments (`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`) in production code
 * 3. `maxFileLines <= 800` across all workspace source/test files
 * 4. Every workspace package defines `scripts.typecheck`
 * 5. DSH 0.3.x / 0.4.x plugin manifests (`packages/dsh-gateway` & `plugins/*`) comply with manifest rules
 *    (`engines.dsh` matches `^0.3.0-rc.1` or `^0.4.0*` range, `dependencies` is `{}`)
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEVFLOW_CFG_PATH = path.join(ROOT, '.devflow', 'config.json')
const cfg = JSON.parse(fs.readFileSync(DEVFLOW_CFG_PATH, 'utf8'))
const MAX_LINES = Number(cfg?.gates?.maxFileLines) || 800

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
      ent.name === '.git' ||
      ent.name === '.vite'
    ) {
      continue
    }
    const relPath = path.posix.join(relDir.replace(/\\/g, '/'), ent.name)
    if (ent.isDirectory()) {
      walkFiles(relPath, out)
    } else if (/\.(ts|tsx|js|mjs|vue)$/.test(ent.name)) {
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

const errors = []
const allFiles = [...walkFiles('packages'), ...walkFiles('nodes'), ...walkFiles('plugins')]

for (const relFile of allFiles) {
  const absFile = path.join(ROOT, relFile)
  const raw = fs.readFileSync(absFile, 'utf8')
  const lines = raw.split(/\r?\n/)
  const isTest = relFile.includes('/test/') || /\.(spec|test)\.(ts|tsx|js|mjs)$/.test(relFile)

  if (lines.length > MAX_LINES) {
    errors.push(
      `[max-file-lines] ${relFile} has ${lines.length} lines (limit: ${MAX_LINES}). Split responsibilities into focused modules <= ${MAX_LINES} lines.`,
    )
  }

  if (!isTest) {
    lines.forEach((line, idx) => {
      if (/@ts-(ignore|expect-error|nocheck)\b/.test(line)) {
        errors.push(
          `[no-ts-suppression] ${relFile}:${idx + 1} uses TypeScript error suppression. Fix the underlying type contract instead.`,
        )
      }
    })
  }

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
}

// Workspace typecheck coverage check
for (const group of ['packages', 'nodes', 'plugins']) {
  const groupDir = path.join(ROOT, group)
  if (!fs.existsSync(groupDir)) continue
  for (const ent of fs.readdirSync(groupDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const pkgJsonPath = path.join(groupDir, ent.name, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    if (!pkgJson?.scripts?.typecheck) {
      errors.push(
        `[workspace-typecheck-coverage] ${group}/${ent.name}/package.json is missing "scripts.typecheck".`,
      )
    }
  }
}

// DSH 0.3.0 plugin manifest check for packages/dsh-gateway and all plugins/*
function validateDshManifest(relPkgDir) {
  const pkgPath = path.join(ROOT, relPkgDir, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    errors.push(`[dsh-manifest] ${relPkgDir}/package.json is missing.`)
    return
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const dshEngine = pkg?.engines?.dsh
  const validDshEngineRe = /^\^(?:0\.3\.0-rc\.1|0\.4\.0(?:-[0-9A-Za-z.-]+)?)(?:\s*\|\|\s*\^0\.4\.0(?:-[0-9A-Za-z.-]+)?)?$/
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

const pluginsDir = path.join(ROOT, 'plugins')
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
  `✅ Architecture check passed (${allFiles.length} files, ${cfg.archRules.length} archRules, DSH 0.3.x/0.4.x manifest valid, maxFileLines <= ${MAX_LINES}).`,
)
