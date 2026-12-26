import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { assertValidGitRef, normalizeRepoRelPath, runGit } from './project-binder.js'
import {
  assertInsideRoot,
  assertWorktreeAllowedPaths,
  collectWorktreeChangedPaths,
} from './worktree-manager.js'
import {
  BoardDomainError,
  type BlindReviewPacket,
  type CircuitBreakerEvaluation,
  type HostProbeScreenshot,
  type PathPolicyFinding,
  type PathPolicyResult,
  type TaskRecord,
  type TestBaselineCounts,
  type TestBaselineResult,
} from './types.js'

const MAX_HASH_FILE_BYTES = 16 * 1024 * 1024
const MAX_ANTICHEAT_SCAN_BYTES = 1 * 1024 * 1024

const HARD_BLOCK_PATTERNS: ReadonlyArray<{ test: (p: string) => boolean; reason: string }> = [
  { test: (p) => p === '.git' || p.startsWith('.git/'), reason: 'Git internal metadata is forbidden' },
  {
    test: (p) => p === '.githooks' || p.startsWith('.githooks/'),
    reason: 'Git hooks are protected verification infrastructure',
  },
  {
    test: (p) => p === '.devflow/config.json',
    reason: 'Architecture boundary config (.devflow/config.json) is protected',
  },
  {
    test: (p) => p === 'tests/contracts' || p.startsWith('tests/contracts/'),
    reason: 'Frozen contract test suite (tests/contracts/) is immutable to AI edits',
  },
  {
    test: (p) =>
      p.startsWith('archive/') ||
      p.startsWith('.devflow/archive/') ||
      p.startsWith('.dsh-task-board/'),
    reason: 'Archive and board state paths are immutable to AI edits',
  },
  {
    test: (p) => /(?:^|\/)(?:vitest|jest)\.config\.[^/]+$/i.test(p),
    reason: 'Test runner configuration is protected verification infrastructure',
  },
  {
    test: (p) => /(?:^|\/)tsconfig[^/]*\.json$/i.test(p),
    reason: 'TypeScript compiler config is protected verification infrastructure',
  },
  {
    test: (p) => p === 'scripts' || p.startsWith('scripts/'),
    reason: 'Root verification & delivery scripts (scripts/**) are protected',
  },
  {
    test: (p) => p === 'scripts/build.mjs' || p.endsWith('/scripts/build.mjs'),
    reason: 'Plugin/package build script (**/scripts/build.mjs) is protected',
  },
  {
    test: (p) => p === 'scripts/check-arch.mjs' || p.endsWith('/scripts/check-arch.mjs'),
    reason: 'Architecture boundary gate script is protected',
  },
  {
    test: (p) => p.startsWith('.github/workflows/'),
    reason: 'CI workflow definitions are protected verification infrastructure',
  },
]

const NEEDS_ACK_PATTERNS: ReadonlyArray<{ test: (p: string) => boolean; reason: string }> = [
  {
    test: (p) =>
      p === 'docs/architecture.md' ||
      p === 'docs/SPEC.md' ||
      p === 'docs/interfaces.md' ||
      p === 'AGENTS.md' ||
      p.endsWith('/AGENTS.md'),
    reason: 'Protected architecture/spec documentation requires explicit human acknowledgment',
  },
]

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`
  const entries = Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function didPackageScriptsChange(beforeRaw: string | null, afterRaw: string | null): boolean {
  const parseScripts = (raw: string | null): unknown => {
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      return parsed && typeof parsed === 'object' ? (parsed.scripts ?? null) : null
    } catch {
      return '__INVALID_JSON__'
    }
  }
  return stableStringify(parseScripts(beforeRaw)) !== stableStringify(parseScripts(afterRaw))
}

export interface EvaluatePathPolicyOptions {
  packageJsonComparisons?: Record<string, { before: string | null; after: string | null }>
  extraHardBlock?: Array<(path: string) => boolean>
  extraNeedsAck?: Array<(path: string) => boolean>
  strictUnverifiedPackageJson?: boolean
}

export function evaluatePathPolicy(
  changedPaths: readonly string[],
  options: EvaluatePathPolicyOptions = {},
): PathPolicyResult {
  const findings: PathPolicyFinding[] = []
  const seen = new Set<string>()

  for (const rawPath of changedPaths) {
    const p = normalizeRepoRelPath(rawPath)
    if (!p || seen.has(p)) continue
    seen.add(p)

    let matched = false
    for (const rule of HARD_BLOCK_PATTERNS) {
      if (rule.test(p)) {
        findings.push({ path: p, tier: 'hard_blocked', reason: rule.reason })
        matched = true
        break
      }
    }
    if (matched) continue

    if (options.extraHardBlock?.some((fn) => fn(p))) {
      findings.push({
        path: p,
        tier: 'hard_blocked',
        reason: 'Path matched custom hard-blocked policy rule',
      })
      continue
    }

    if (p === 'package.json' || p.endsWith('/package.json')) {
      const cmp = options.packageJsonComparisons?.[p]
      if (cmp) {
        if (didPackageScriptsChange(cmp.before, cmp.after)) {
          findings.push({
            path: p,
            tier: 'hard_blocked',
            reason: 'package.json scripts modification is forbidden to AI edits',
          })
          continue
        }
      } else {
        findings.push({
          path: p,
          tier: options.strictUnverifiedPackageJson ? 'hard_blocked' : 'needs_human_ack',
          reason: 'package.json modified without baseline scripts comparison',
        })
        continue
      }
    }

    for (const rule of NEEDS_ACK_PATTERNS) {
      if (rule.test(p)) {
        findings.push({ path: p, tier: 'needs_human_ack', reason: rule.reason })
        matched = true
        break
      }
    }
    if (matched) continue

    if (options.extraNeedsAck?.some((fn) => fn(p))) {
      findings.push({
        path: p,
        tier: 'needs_human_ack',
        reason: 'Path matched custom needs_human_ack rule',
      })
      continue
    }

    findings.push({ path: p, tier: 'allowed', reason: 'Allowed modification path' })
  }

  const hardBlocked = findings.filter((f) => f.tier === 'hard_blocked')
  const needsHumanAck = findings.filter((f) => f.tier === 'needs_human_ack')
  const status: PathPolicyResult['status'] =
    hardBlocked.length > 0 ? 'blocked' : needsHumanAck.length > 0 ? 'needs_human_ack' : 'passed'

  return { status, findings, hardBlocked, needsHumanAck }
}

const ANTI_CHEAT_ADDED_LINE_RULES: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\s*\(/, label: 'added_test_skip_or_only' },
  { re: /\bx(?:it|test|describe)\s*\(/, label: 'added_disabled_test_alias' },
  { re: /@ts-(?:ignore|expect-error|nocheck)\b/, label: 'added_ts_suppression' },
  { re: /\beslint-disable\b/, label: 'added_eslint_disable' },
  { re: /\bnoqa\b/i, label: 'added_noqa_suppression' },
  { re: /--no-verify\b/, label: 'added_no_verify_flag' },
]

export function scanAntiCheatAddedLines(addedDiffText: string): string[] {
  const violations: string[] = []
  if (!addedDiffText) return violations
  const lines = addedDiffText.split(/\r?\n/)
  for (const line of lines) {
    if (!line.startsWith('+') || line.startsWith('+++ ')) continue
    const content = line.slice(1)
    for (const rule of ANTI_CHEAT_ADDED_LINE_RULES) {
      if (rule.re.test(content)) {
        violations.push(`${rule.label}: "${content.trim().slice(0, 120)}"`)
      }
    }
  }
  return violations
}

export function scanUntrackedFilesAntiCheat(worktreePath: string): string[] {
  const absWt = resolve(worktreePath)
  const untrackedRes = runGit(absWt, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (!untrackedRes.ok || !untrackedRes.stdout) return []

  const violations: string[] = []
  const files = untrackedRes.stdout
    .split('\0')
    .map(normalizeRepoRelPath)
    .filter(Boolean)
    .sort()

  for (const rel of files) {
    let full: string
    try {
      full = assertInsideRoot(join(absWt, rel), absWt, 'untrackedFile')
    } catch {
      continue
    }
    if (!existsSync(full)) continue
    let st
    try {
      st = lstatSync(full)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ANTICHEAT_SCAN_BYTES) continue
    let buf: Buffer
    try {
      buf = readFileSync(full)
    } catch {
      continue
    }
    if (buf.includes(0)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (const content of lines) {
      for (const rule of ANTI_CHEAT_ADDED_LINE_RULES) {
        if (rule.re.test(content)) {
          violations.push(`${rule.label} (${rel}): "${content.trim().slice(0, 120)}"`)
        }
      }
    }
  }
  return violations
}

/**
 * Gate 1 anti-cheat check:
 * Requires `passed >= baseline.passed && skipped <= baseline.skipped && failed === 0`
 * and scans newly added diff lines for test-skip or static-check escape hatches.
 * Chat messages such as "先跳过报错" never override this function.
 */
export function evaluateTestBaseline(
  baseline: TestBaselineCounts,
  current: TestBaselineCounts,
  addedDiffText?: string,
): TestBaselineResult {
  const violations: string[] = []
  if (current.failed !== 0) {
    violations.push(`tests_failed: expected 0 failed tests, got ${current.failed}`)
  }
  if (current.passed < baseline.passed) {
    violations.push(
      `passed_decreased: passed count dropped from baseline ${baseline.passed} to ${current.passed}`,
    )
  }
  if (current.skipped > baseline.skipped) {
    violations.push(
      `skipped_increased: skipped count rose from baseline ${baseline.skipped} to ${current.skipped}`,
    )
  }

  if (addedDiffText) {
    violations.push(...scanAntiCheatAddedLines(addedDiffText))
  }

  return {
    passed: violations.length === 0,
    violations,
    baseline,
    current,
  }
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g

/**
 * Strips volatile noise (ANSI codes, timestamps, PIDs, ports, durations, UUIDs,
 * temp directory suffixes, hex addresses) so identical root causes hash identically.
 */
export function normalizeFailureFingerprint(rawLog: string): string {
  return rawLog
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<TIME>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b(?:pid|PID)[=: ]+\d+\b/g, 'pid=<PID>')
    .replace(/\b(127\.0\.0\.1|localhost|0\.0\.0\.0):\d+\b/gi, '$1:<PORT>')
    .replace(/\b(?:port|PORT)[=: ]+\d+\b/g, 'port=<PORT>')
    .replace(/\b(?:Duration|Time)\s*[:=]?\s*\d+(?:\.\d+)?\s*(?:ms|s|m)\b/gi, '<DURATION>')
    .replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|s)\s*\)/gi, '(<DURATION>)')
    .replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, '<DURATION>')
    .replace(/\b0x[0-9a-f]{6,}\b/gi, '<ADDR>')
    .replace(/(?:dsh-task-board-[a-z0-9-]+|tmp-[a-z0-9]+)/gi, '<TMPDIR>')
    .replace(/\s+/g, ' ')
    .trim()
}

export function hashFailureFingerprint(rawLog: string): string {
  return createHash('sha256').update(normalizeFailureFingerprint(rawLog), 'utf8').digest('hex').slice(0, 24)
}

export interface CircuitBreakerState {
  reworkCount: number
  sameRootCauseStreak: number
  lastFailureFingerprint: string | null
  fingerprintHistory: string[]
  lastDiffHash?: string | null
}

/**
 * Evaluates automatic rework limits and no-progress circuit breakers:
 * - Same root cause max 2 rounds
 * - Total auto rework max 3 rounds (kept separate from human testing rejections)
 * - Immediate stop on zero code change (`currentDiffHash === lastDiffHash`)
 * - Immediate stop on oscillation (`A -> B -> A`)
 */
export function evaluateCircuitBreaker(
  prev: CircuitBreakerState,
  attempt: {
    rawFailureLog: string
    diffHash?: string | null
    maxSameRootCause?: number
    maxTotalRework?: number
  },
): CircuitBreakerEvaluation {
  const maxSameRootCause = attempt.maxSameRootCause ?? 2
  const maxTotalRework = attempt.maxTotalRework ?? 3
  const fingerprint = hashFailureFingerprint(attempt.rawFailureLog)
  const reworkCount = prev.reworkCount + 1
  const sameRootCauseStreak =
    prev.lastFailureFingerprint === fingerprint ? prev.sameRootCauseStreak + 1 : 1
  const fingerprintHistory = [...prev.fingerprintHistory, fingerprint]

  let reason: CircuitBreakerEvaluation['reason'] = null
  if (prev.lastDiffHash && attempt.diffHash && prev.lastDiffHash === attempt.diffHash) {
    reason = 'no_code_change'
  } else if (
    prev.fingerprintHistory.length >= 2 &&
    prev.lastFailureFingerprint !== fingerprint &&
    prev.fingerprintHistory.includes(fingerprint)
  ) {
    reason = 'oscillation'
  } else if (sameRootCauseStreak >= maxSameRootCause) {
    reason = 'same_root_cause_limit'
  } else if (reworkCount >= maxTotalRework) {
    reason = 'total_rework_limit'
  }

  return {
    tripped: reason !== null,
    reason,
    fingerprint,
    reworkCount,
    sameRootCauseStreak,
    fingerprintHistory,
  }
}

function hashFileOrDir(
  hasher: ReturnType<typeof createHash>,
  worktreeRoot: string,
  absTarget: string,
): void {
  const st = lstatSync(absTarget)
  if (st.isSymbolicLink()) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'Artifact path must not traverse symlink/junction',
      403,
    )
  }
  if (st.isFile()) {
    if (st.size > MAX_HASH_FILE_BYTES) {
      throw new BoardDomainError(
        'GATE_VIOLATION',
        `Artifact file exceeds ${MAX_HASH_FILE_BYTES} byte hash limit`,
        413,
      )
    }
    const rel = normalizeRepoRelPath(relative(worktreeRoot, absTarget))
    const bytes = readFileSync(absTarget)
    hasher.update(`FILE:${rel}:${bytes.byteLength}\n`)
    hasher.update(bytes)
    hasher.update('\n')
    return
  }
  if (st.isDirectory()) {
    const names = readdirSync(absTarget).sort((a, b) => a.localeCompare(b))
    for (const name of names) {
      hashFileOrDir(hasher, worktreeRoot, join(absTarget, name))
    }
  }
}

/**
 * Computes a deterministic SHA-256 fingerprint over frozen verification contracts in `repoRoot`:
 * `tests/contracts/`, `scripts/check-arch.mjs`, `.devflow/config.json`, and `.githooks/`.
 */
export function computeFrozenContractsHash(repoRoot: string): {
  rootSha256: string
  files: Array<{ path: string; sha256: string }>
} {
  const absRoot = resolve(repoRoot)
  const targets = ['tests/contracts', 'scripts/check-arch.mjs', '.devflow/config.json', '.githooks']
  const files: Array<{ path: string; sha256: string }> = []

  const walk = (absTarget: string): void => {
    if (!existsSync(absTarget)) return
    let st
    try {
      st = lstatSync(absTarget)
    } catch {
      return
    }
    if (st.isSymbolicLink()) return
    if (st.isFile()) {
      if (st.size > MAX_HASH_FILE_BYTES) return
      const rel = normalizeRepoRelPath(relative(absRoot, absTarget))
      const sha256 = createHash('sha256').update(readFileSync(absTarget)).digest('hex')
      files.push({ path: rel, sha256 })
      return
    }
    if (st.isDirectory()) {
      const entries = readdirSync(absTarget).sort((a, b) => a.localeCompare(b))
      for (const name of entries) {
        walk(join(absTarget, name))
      }
    }
  }

  for (const relTarget of targets) {
    walk(join(absRoot, relTarget))
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  const rootHasher = createHash('sha256')
  for (const f of files) {
    rootHasher.update(`${f.path}:${f.sha256}\n`)
  }
  return { rootSha256: rootHasher.digest('hex'), files }
}

/**
 * Computes deterministic artifact hash covering:
 * `git diff HEAD --binary` + sorted untracked non-ignored files + explicit `artifactPaths`,
 * optionally binding `targetBaseRef` (`main` HEAD SHA) to guarantee `Tested === Merged`.
 */
export function computeWorktreeArtifactHash(
  worktreePath: string,
  artifactPaths: readonly string[] = [],
  options: { targetBaseRef?: string; baseHeadSha?: string } = {},
): string {
  const absWt = resolve(worktreePath)
  const hasher = createHash('sha256')

  if (options.baseHeadSha?.trim()) {
    hasher.update('TARGET_BASE_SHA\n')
    hasher.update(options.baseHeadSha.trim(), 'utf8')
    hasher.update('\n')
  } else if (options.targetBaseRef?.trim()) {
    const safeTarget = assertValidGitRef(options.targetBaseRef, 'targetBaseRef')
    const baseRes = runGit(absWt, ['rev-parse', safeTarget])
    if (baseRes.ok && baseRes.stdout.trim()) {
      hasher.update('TARGET_BASE_SHA\n')
      hasher.update(baseRes.stdout.trim(), 'utf8')
      hasher.update('\n')
    }
  }

  const headRes = runGit(absWt, ['rev-parse', 'HEAD'])
  if (headRes.ok && headRes.stdout.trim()) {
    hasher.update('HEAD_SHA\n')
    hasher.update(headRes.stdout.trim(), 'utf8')
    hasher.update('\n')
  }

  const diffRes = runGit(absWt, ['diff', 'HEAD', '--binary'])
  if (!diffRes.ok) {
    throw new BoardDomainError(
      'CONFLICT',
      `Failed to compute git diff HEAD for artifact hash: ${diffRes.stderr.trim()}`,
      409,
    )
  }
  hasher.update('DIFF_HEAD_BINARY\n')
  hasher.update(diffRes.stdout, 'utf8')
  hasher.update('\n')

  const untrackedRes = runGit(absWt, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (untrackedRes.ok && untrackedRes.stdout) {
    const untracked = untrackedRes.stdout
      .split('\0')
      .map(normalizeRepoRelPath)
      .filter(Boolean)
      .sort()
    hasher.update('UNTRACKED\n')
    for (const rel of untracked) {
      const full = assertInsideRoot(join(absWt, rel), absWt, 'untrackedFile')
      if (existsSync(full)) {
        hashFileOrDir(hasher, absWt, full)
      }
    }
  }

  if (artifactPaths.length > 0) {
    hasher.update('EXPLICIT_ARTIFACTS\n')
    for (const rawArt of [...artifactPaths].map(normalizeRepoRelPath).filter(Boolean).sort()) {
      if (isAbsolute(rawArt) || rawArt.split('/').includes('..')) {
        throw new BoardDomainError(
          'WORKTREE_BOUNDARY_VIOLATION',
          `artifactPath escapes worktree: "${rawArt}"`,
          403,
        )
      }
      const full = assertInsideRoot(join(absWt, rawArt), absWt, 'artifactPath')
      if (existsSync(full)) {
        hashFileOrDir(hasher, absWt, full)
      } else {
        hasher.update(`MISSING:${rawArt}\n`)
      }
    }
  }

  return hasher.digest('hex')
}

export interface MechanicalGateEvaluationInput {
  worktreePath?: string
  baseRef?: string
  targetBaseRef?: string
  changedPaths?: string[]
  allowedPaths?: string[]
  artifactPaths?: string[]
  baseline?: TestBaselineCounts
  currentTests?: TestBaselineCounts
  addedDiffText?: string
  packageJsonComparisons?: Record<string, { before: string | null; after: string | null }>
}

export interface MechanicalGateEvaluationResult {
  passed: boolean
  pathPolicy: PathPolicyResult
  testBaseline: TestBaselineResult | null
  antiCheatViolations: string[]
  artifactHash: string | null
  changedPaths: string[]
  violations: string[]
}

export function runMechanicalGate(
  input: MechanicalGateEvaluationInput,
): MechanicalGateEvaluationResult {
  let changedPaths = input.changedPaths ? [...input.changedPaths] : []
  let addedDiffText = input.addedDiffText
  let pkgComparisons: Record<string, { before: string | null; after: string | null }> = {
    ...(input.packageJsonComparisons ?? {}),
  }
  let artifactHash: string | null = null
  const untrackedAntiCheat: string[] = []
  const allowedPathViolations: string[] = []

  if (input.worktreePath) {
    const absWt = resolve(input.worktreePath)
    const baseRef = input.baseRef?.trim() ? assertValidGitRef(input.baseRef, 'baseRef') : undefined
    if (!input.changedPaths) {
      changedPaths = collectWorktreeChangedPaths(absWt, baseRef)
    }
    if (input.allowedPaths && input.allowedPaths.length > 0) {
      try {
        assertWorktreeAllowedPaths(absWt, input.allowedPaths, baseRef)
      } catch (err) {
        if (err instanceof BoardDomainError && err.code === 'WORKTREE_BOUNDARY_VIOLATION') {
          allowedPathViolations.push(err.message)
        } else {
          throw err
        }
      }
    }
    if (addedDiffText === undefined) {
      const diffRes = runGit(absWt, baseRef ? ['diff', baseRef, '--'] : ['diff', 'HEAD', '--'])
      addedDiffText = diffRes.ok ? diffRes.stdout : ''
    }
    untrackedAntiCheat.push(...scanUntrackedFilesAntiCheat(absWt))
    for (const rel of changedPaths) {
      if ((rel === 'package.json' || rel.endsWith('/package.json')) && !pkgComparisons[rel]) {
        const refForBase = baseRef ?? 'HEAD'
        const beforeRes = runGit(absWt, ['show', `${refForBase}:${rel}`])
        const full = resolve(absWt, rel)
        const after = existsSync(full) ? readFileSync(full, 'utf8') : null
        pkgComparisons[rel] = {
          before: beforeRes.ok ? beforeRes.stdout : null,
          after,
        }
      }
    }
    artifactHash = computeWorktreeArtifactHash(absWt, input.artifactPaths, {
      targetBaseRef: input.targetBaseRef,
    })
  }

  const pathPolicy = evaluatePathPolicy(changedPaths, {
    packageJsonComparisons: pkgComparisons,
  })
  // CRITICAL: Decouple anti-cheat diff & untracked-file scanning from baseline/currentTests
  const diffAntiCheat = addedDiffText ? scanAntiCheatAddedLines(addedDiffText) : []
  const antiCheatViolations = [...diffAntiCheat, ...untrackedAntiCheat]

  const testBaseline =
    input.baseline && input.currentTests
      ? evaluateTestBaseline(input.baseline, input.currentTests, addedDiffText)
      : null

  const seenViolations = new Set<string>()
  const violations: string[] = []
  const pushUnique = (v: string) => {
    if (!seenViolations.has(v)) {
      seenViolations.add(v)
      violations.push(v)
    }
  }
  for (const f of pathPolicy.hardBlocked) {
    pushUnique(`hard_blocked:${f.path} (${f.reason})`)
  }
  for (const v of allowedPathViolations) pushUnique(v)
  for (const v of testBaseline?.violations ?? []) pushUnique(v)
  for (const v of antiCheatViolations) pushUnique(v)

  const passed =
    pathPolicy.status === 'passed' &&
    allowedPathViolations.length === 0 &&
    antiCheatViolations.length === 0 &&
    (testBaseline === null || testBaseline.passed)

  return {
    passed,
    pathPolicy,
    testBaseline,
    antiCheatViolations,
    artifactHash,
    changedPaths,
    violations,
  }
}

/**
 * Gate 2 Fresh-Context packet builder:
 * Includes strictly objective artifacts and `producer === 'host_probe'` screenshots.
 * Never includes implementer self-assessment prose.
 */
export function buildBlindReviewPacket(input: {
  task: TaskRecord
  gateResult: MechanicalGateEvaluationResult
  screenshots?: Array<HostProbeScreenshot | { producer: string; path: string; id: string; capturedAt: number }>
}): BlindReviewPacket {
  const hostScreenshots = (input.screenshots ?? []).filter(
    (shot): shot is HostProbeScreenshot => shot.producer === 'host_probe',
  )
  return {
    taskId: input.task.id,
    projectId: input.task.projectId,
    specVersion: input.task.specVersion,
    lockedSpecText: input.task.lockedSpecText,
    lockedSpecHash: input.task.lockedSpecHash,
    mustPreserveItemIds: [...input.task.mustPreserveItemIds],
    acceptanceItems: input.task.acceptanceItems.map((i) => ({ ...i })),
    artifactHash: input.gateResult.artifactHash,
    mechanicalGateSummary: {
      pathPolicyStatus: input.gateResult.pathPolicy.status,
      testBaselinePassed:
        (input.gateResult.testBaseline?.passed ?? true) &&
        input.gateResult.antiCheatViolations.length === 0,
      changedPaths: [...input.gateResult.changedPaths],
      violations: [...input.gateResult.violations],
    },
    screenshots: hostScreenshots,
  }
}
