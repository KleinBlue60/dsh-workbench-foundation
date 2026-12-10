#!/usr/bin/env node
/**
 * Deterministic Architecture & Boundary Gate (`pnpm run check:arch`)
 *
 * Enforces:
 * 1. All 8 cross-package `archRules` from `.devflow/config.json` (including resolved relative paths)
 * 2. Intra-kernel 2.1 foundation isolation (`packages/kernel/src/services/**` -> no `components/` or `adapters/`)
 * 3. Leaf contract purity (`@workbench/shared` has zero legacy `collab` leaks) & C9 DSH-decoupling
 * 4. `ComponentManifest` (`manifests.ts`) <-> Cordis `Service.inject` structural consistency
 * 5. Zero TypeScript suppression comments (`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`) in production code
 * 6. `maxFileLines <= 800` across all packages/plugins (with strict ratchet ceiling on 5 legacy files)
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEVFLOW_CFG_PATH = path.join(ROOT, '.devflow', 'config.json')
const cfg = JSON.parse(fs.readFileSync(DEVFLOW_CFG_PATH, 'utf8'))
const MAX_LINES = Number(cfg?.gates?.maxFileLines) || 800

/**
 * Frozen ratchet ceilings for the 5 pre-existing legacy/test files tracked in TODO.md M6.
 * These ceilings may ONLY be lowered or deleted as files are split/retired — never raised.
 */
const FROZEN_LEGACY_CEILINGS = new Map([
  ['plugins/collab-legacy/src/services/collab.ts', 2254],
  ['plugins/collab-legacy/test/collab.spec.ts', 842],
  ['plugins/harness-compare/test/batch1-regressions.spec.ts', 1937],
  ['plugins/harness-compare/test/batch2-regressions.spec.ts', 2202],
  ['plugins/harness-compare/test/harness-compare.spec.ts', 1061],
])

const CORDIS_BUILTIN_INJECTS = new Set(['timer'])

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
const allFiles = [...walkFiles('packages'), ...walkFiles('plugins')]

// 1. Cross-package archRules + Intra-kernel 2.1 boundary + Suppression & Line-count checks
for (const relFile of allFiles) {
  const absFile = path.join(ROOT, relFile)
  const raw = fs.readFileSync(absFile, 'utf8')
  const lines = raw.split(/\r?\n/)
  const lineCount = lines.length
  const isTest = relFile.includes('/test/') || /\.(spec|test)\.(ts|tsx|js|mjs)$/.test(relFile)

  // Rule: maxFileLines <= 800 (with frozen legacy ratchet)
  const ceiling = FROZEN_LEGACY_CEILINGS.get(relFile) ?? MAX_LINES
  if (lineCount > ceiling) {
    errors.push(
      `[max-file-lines] ${relFile} has ${lineCount} lines (limit: ${ceiling}). Split responsibilities into focused modules <= ${MAX_LINES} lines.`,
    )
  }

  // Rule: zero TS suppressions in production source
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
  const fileDir = path.posix.dirname(relFile)

  // Rule: .devflow/config.json archRules
  for (const rule of cfg.archRules || []) {
    if (!globToRegex(rule.from).test(relFile)) continue
    for (const spec of specs) {
      const resolvedRel = spec.startsWith('.')
        ? path.posix.normalize(path.posix.join(fileDir, spec))
        : null

      for (const forbid of rule.forbidImports || []) {
        const re = globToRegex(forbid)
        let matched =
          re.test(spec) || (forbid.endsWith('/*') && spec.startsWith(forbid.slice(0, -1)))

        if (!matched && resolvedRel) {
          if (
            forbid === '../server/*' &&
            /^plugins\/[^/]+\/src\/server(\/|$)/.test(resolvedRel)
          ) {
            matched = true
          } else if (
            forbid === '../client/*' &&
            /^plugins\/[^/]+\/src\/client(\/|$)/.test(resolvedRel)
          ) {
            matched = true
          } else if (
            forbid === '@workbench/plugin-*' &&
            /^plugins\/([^/]+)\//.test(relFile) &&
            /^plugins\/([^/]+)\//.test(resolvedRel) &&
            relFile.split('/')[1] !== resolvedRel.split('/')[1]
          ) {
            matched = true
          }
        }

        if (matched) {
          errors.push(
            `[arch-rule:${rule.id}] ${relFile} imports forbidden "${spec}" (violates "${forbid}"). ${rule.description}`,
          )
        }
      }
    }
  }

  // Rule: Intra-kernel 2.1 base isolation (`services/` must NEVER import `components/` or `adapters/`)
  if (relFile.startsWith('packages/kernel/src/services/')) {
    for (const spec of specs) {
      if (!spec.startsWith('.')) continue
      const resolvedRel = path.posix.normalize(path.posix.join(fileDir, spec))
      if (
        resolvedRel.startsWith('packages/kernel/src/components/') ||
        resolvedRel.startsWith('packages/kernel/src/adapters/')
      ) {
        errors.push(
          `[kernel-2.1-base-isolation] ${relFile} imports "${spec}" (${resolvedRel}). 2.1 foundation services (Stage II Rust target) must never depend on upper-layer components or adapters.`,
        )
      }
    }
  }

  // Rule: Leaf contract purity (`@workbench/shared` must not contain legacy `collab:` schemas)
  if (relFile.startsWith('packages/shared/src/')) {
    if (relFile.endsWith('/collab.ts') || /\bcollab:[a-z]/i.test(stripComments(raw))) {
      errors.push(
        `[shared-leaf-purity] ${relFile} contains legacy "collab" domain contracts. Keep plugin-specific schemas inside their plugin package via declaration merging.`,
      )
    }
  }

  // Rule: Single canonical safeJoin path-fencing SSOT (`packages/kernel/src/services/fs-fence.ts`)
  if (!isTest && relFile !== 'packages/kernel/src/services/fs-fence.ts') {
    if (/\bfunction\s+safeJoin\b/.test(stripComments(raw))) {
      errors.push(
        `[single-fs-fence-ssot] ${relFile} defines a duplicate "safeJoin" implementation. Import the canonical "safeJoin" from "@workbench/kernel" (fs-fence.ts).`,
      )
    }
  }

  // Rule: Client SDK must never fall back to `any` on RPC return types
  if (relFile.startsWith('packages/client-sdk/src/')) {
    if (/:\s*any\b|\bas\s+any\b|<any>/.test(stripComments(raw))) {
      errors.push(
        `[no-client-sdk-any] ${relFile} contains "any". Use WorkbenchRpcRegistry / unknown instead.`,
      )
    }
  }

  // Rule: C9 DSH-decoupling in capability components & non-DSH adapters
  if (
    relFile.startsWith('packages/kernel/src/components/') ||
    (relFile.startsWith('packages/kernel/src/adapters/') && !relFile.includes('/dsh-'))
  ) {
    const cleaned = stripComments(raw)
    const dshLeak = /\b(permissionPresets|sessionController|dsh\.worktrees|dsh-bridge)\b/.exec(
      cleaned,
    )
    if (dshLeak) {
      errors.push(
        `[c9-dsh-decoupling] ${relFile} references DSH-specific host symbol "${dshLeak[1]}". Keep DSH host glue strictly inside packages/dsh-bridge and dsh-adapter.ts.`,
      )
    }
  }
}

// 2. ComponentManifest <-> Cordis Service.inject structural alignment
function verifyManifestServiceSync() {
  const kernelSrcFiles = walkFiles('packages/kernel/src')
  /** Map<serviceName, { file: string, injects: string[] }> */
  const cordisServices = new Map()

  for (const relFile of kernelSrcFiles) {
    const raw = stripComments(fs.readFileSync(path.join(ROOT, relFile), 'utf8'))
    const superMatches = [...raw.matchAll(/super\(\s*ctx\s*,\s*['"]([A-Za-z0-9_]+)['"]/g)]
    if (superMatches.length === 0) continue

    let injects = []
    const injectMatch = /static\s+inject\s*=\s*\[([^\]]*)\]/.exec(raw)
    if (injectMatch) {
      injects = [...injectMatch[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1])
    }
    for (const sm of superMatches) {
      cordisServices.set(sm[1], { file: relFile, injects })
    }
  }

  const manifestSrc = stripComments(
    fs.readFileSync(path.join(ROOT, 'packages/kernel/src/components/manifests.ts'), 'utf8'),
  )
  const blockRe = /\{([^{}]*\bid:\s*['"]comp-[^'"]+['"][^{}]*)\}/g
  const parseArr = (block, key) => {
    const m = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(block)
    if (!m) return []
    return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])
  }

  let manifestCount = 0
  let bm
  while ((bm = blockRe.exec(manifestSrc)) !== null) {
    const block = bm[1]
    const id = /\bid:\s*['"]([^'"]+)['"]/.exec(block)?.[1]
    const runtime = /\bruntime:\s*['"]([^'"]+)['"]/.exec(block)?.[1]
    if (!id || runtime !== 'kernel') continue
    manifestCount += 1

    const provides = parseArr(block, 'provides')
    const declaredDeps = new Set([
      ...parseArr(block, 'requires'),
      ...parseArr(block, 'optionalRequires'),
    ])

    for (const svcName of provides) {
      const svc = cordisServices.get(svcName)
      if (!svc) {
        errors.push(
          `[manifest-inject-sync] ComponentManifest "${id}" provides "${svcName}", but no Cordis Service calling super(ctx, '${svcName}') exists in packages/kernel/src.`,
        )
        continue
      }
      for (const inj of svc.injects) {
        if (CORDIS_BUILTIN_INJECTS.has(inj)) continue
        if (provides.includes(inj)) continue
        if (!declaredDeps.has(inj)) {
          errors.push(
            `[manifest-inject-sync] Service "${svcName}" (${svc.file}) injects "${inj}", which is missing from ComponentManifest "${id}" requires/optionalRequires in manifests.ts.`,
          )
        }
      }
    }
  }

  if (manifestCount === 0) {
    errors.push('[manifest-inject-sync] Failed to parse kernel ComponentManifests from manifests.ts.')
  }
}

verifyManifestServiceSync()

// 3. Full workspace typecheck script coverage (8/8 packages, zero blind spots)
for (const group of ['packages', 'plugins']) {
  const groupDir = path.join(ROOT, group)
  if (!fs.existsSync(groupDir)) continue
  for (const ent of fs.readdirSync(groupDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const pkgJsonPath = path.join(groupDir, ent.name, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    if (!pkgJson?.scripts?.typecheck) {
      errors.push(
        `[workspace-typecheck-coverage] ${group}/${ent.name}/package.json is missing "scripts.typecheck". Every workspace package must be covered by "pnpm run typecheck".`,
      )
    }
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
  `✅ Architecture check passed (${allFiles.length} files, ${cfg.archRules.length} archRules, kernel 2.1 isolation, C9 decoupling, manifest-inject sync, maxFileLines <= ${MAX_LINES}).`,
)
