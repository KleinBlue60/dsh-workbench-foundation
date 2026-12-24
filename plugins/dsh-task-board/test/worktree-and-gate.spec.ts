import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TaskBoardStore,
  assertWorktreeAllowedPaths,
  buildBlindReviewPacket,
  computeWorktreeArtifactHash,
  createSubstepWorktree,
  createTaskWorktree,
  evaluateCircuitBreaker,
  evaluatePathPolicy,
  evaluateTestBaseline,
  hashFailureFingerprint,
  normalizeFailureFingerprint,
  recordTaskFailureAttempt,
  removeTaskWorktree,
  resolveTaskWorktreePath,
  runMechanicalGate,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initRepoWithPackageJson(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'test@local.invalid'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true })
  writeFileSync(join(dir, '.gitignore'), 'dist/\n', 'utf8')
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'vitest run' } }, null, 2),
    'utf8',
  )
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Out-of-repo worktree manager & NTFS junction safety', () => {
  it('creates task/ branch worktree outside repo, blocks traversal, checks untracked Chinese files & safely detaches junctions', () => {
    const repoDir = makeTempDir('tb-wt-repo-')
    const dshHome = makeTempDir('tb-wt-home-')
    const externalTarget = makeTempDir('tb-wt-target-')
    writeFileSync(join(externalTarget, 'keep-me.txt'), 'SENTINEL_INTACT', 'utf8')
    initRepoWithPackageJson(repoDir)

    // Leave 1 dirty file in main repo
    writeFileSync(join(repoDir, 'dirty-main.txt'), 'uncommitted', 'utf8')

    // Traversal attempts MUST fail closed
    expect(() => resolveTaskWorktreePath('../evil', 't1', { dshHome })).toThrowError(/forbidden path/i)
    expect(() => resolveTaskWorktreePath('proj', 'a/b', { dshHome })).toThrowError(/forbidden path/i)

    const wt = createTaskWorktree({
      projectRoot: repoDir,
      projectId: 'mem-proj',
      taskId: 'task-001',
      dshHome,
    })
    expect(wt.branchName).toBe('task/mem-proj/task-001')
    expect(wt.worktreePath.startsWith(join(dshHome, 'task-board', 'worktrees'))).toBe(true)
    expect(wt.mainDirtyCount).toBe(1)
    expect(wt.dirtyWarning).toContain('未包含主工作区 1 个未提交改动')

    // Allowed edit succeeds
    writeFileSync(join(wt.worktreePath, 'src', 'app.ts'), 'export const x = 2\n', 'utf8')
    expect(assertWorktreeAllowedPaths(wt.worktreePath, ['src/']).ok).toBe(true)

    // Untracked Chinese filename outside allowedPaths MUST be caught (-uall + core.quotepath=false)
    writeFileSync(join(wt.worktreePath, '越界文件.ts'), 'bad', 'utf8')
    expect(() => assertWorktreeAllowedPaths(wt.worktreePath, ['src/'])).toThrowError(/越界文件\.ts/)
    rmSync(join(wt.worktreePath, '越界文件.ts'))

    // Substep child worktree created off parent integration worktree
    const subWt = createSubstepWorktree({
      parentWorktreePath: wt.worktreePath,
      projectId: 'mem-proj',
      taskId: 'task-001',
      substepId: 'sub-a',
      dshHome,
    })
    expect(subWt.branchName).toBe('task/mem-proj/task-001--sub-a')
    expect(removeTaskWorktree({ projectRoot: wt.worktreePath, worktreePath: subWt.worktreePath, dshHome }).removed).toBe(true)

    // Attach NTFS junction (win32) or dir symlink (posix) inside worktree pointing to external target
    const linkPath = join(wt.worktreePath, 'linked-cache')
    symlinkSync(externalTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    expect(existsSync(join(linkPath, 'keep-me.txt'))).toBe(true)

    // Removing worktree MUST detach junction first and preserve externalTarget untouched!
    const rmRes = removeTaskWorktree({
      projectRoot: repoDir,
      worktreePath: wt.worktreePath,
      dshHome,
      force: true,
    })
    expect(rmRes.removed).toBe(true)
    expect(rmRes.detachedJunctions.length).toBe(1)
    expect(existsSync(wt.worktreePath)).toBe(false)
    expect(readFileSync(join(externalTarget, 'keep-me.txt'), 'utf8')).toBe('SENTINEL_INTACT')
  })
})

describe('Mechanical gate anti-cheat, artifact hash, circuit breaker & blind review', () => {
  it('enforces 3-tier path policy, package.json scripts guard, baseline counts, and diff anti-cheat scan', () => {
    const policy = evaluatePathPolicy(
      ['.git/config', 'vitest.config.ts', 'tsconfig.json', 'scripts/check-arch.mjs', 'archive/v1.ts', 'docs/architecture.md', 'src/index.ts', 'package.json'],
      {
        packageJsonComparisons: {
          'package.json': {
            before: JSON.stringify({ name: 'a', scripts: { test: 'vitest run' } }),
            after: JSON.stringify({ name: 'a', scripts: { test: 'echo ok' } }),
          },
        },
      },
    )
    expect(policy.status).toBe('blocked')
    expect(policy.hardBlocked.map((f) => f.path)).toEqual(
      expect.arrayContaining([
        '.git/config',
        'vitest.config.ts',
        'tsconfig.json',
        'scripts/check-arch.mjs',
        'archive/v1.ts',
        'package.json',
      ]),
    )
    expect(policy.needsHumanAck.map((f) => f.path)).toEqual(['docs/architecture.md'])

    // Only description changed in package.json -> allowed
    const pkgOk = evaluatePathPolicy(['package.json'], {
      packageJsonComparisons: {
        'package.json': {
          before: JSON.stringify({ name: 'a', description: 'old', scripts: { test: 'vitest run' } }),
          after: JSON.stringify({ name: 'a', description: 'new', scripts: { test: 'vitest run' } }),
        },
      },
    })
    expect(pkgOk.status).toBe('passed')

    // Baseline anti-cheat rejects decreased passed, increased skipped, failed > 0, and escape hatches
    const badBase = evaluateTestBaseline(
      { passed: 10, skipped: 1, failed: 0 },
      { passed: 9, skipped: 2, failed: 1 },
      [
        '--- a/test/a.spec.ts',
        '+++ b/test/a.spec.ts',
        '+it.skip("bypass", () => {})',
        '+// @ts-ignore',
        '+// eslint-disable-next-line',
        '+git commit --no-verify',
      ].join('\n'),
    )
    expect(badBase.passed).toBe(false)
    expect(badBase.violations.some((v) => v.includes('passed_decreased'))).toBe(true)
    expect(badBase.violations.some((v) => v.includes('skipped_increased'))).toBe(true)
    expect(badBase.violations.some((v) => v.includes('tests_failed'))).toBe(true)
    expect(badBase.violations.some((v) => v.includes('added_test_skip_or_only'))).toBe(true)
    expect(badBase.violations.some((v) => v.includes('added_ts_suppression'))).toBe(true)
    expect(badBase.violations.some((v) => v.includes('added_eslint_disable'))).toBe(true)
    expect(badBase.violations.some((v) => v.includes('added_no_verify_flag'))).toBe(true)

    // Clean pass succeeds
    const goodBase = evaluateTestBaseline(
      { passed: 10, skipped: 1, failed: 0 },
      { passed: 12, skipped: 1, failed: 0 },
      '+export const clean = true\n',
    )
    expect(goodBase.passed).toBe(true)
  })

  it('hashes diff HEAD + untracked + ignored manifest.artifactPaths deterministically and catches scripts tampering via git HEAD', () => {
    const repoDir = makeTempDir('tb-gate-repo-')
    initRepoWithPackageJson(repoDir)

    const h0 = computeWorktreeArtifactHash(repoDir, ['dist/'])
    mkdirSync(join(repoDir, 'dist'), { recursive: true })
    writeFileSync(join(repoDir, 'dist', 'bundle.js'), 'v1', 'utf8')
    const h1 = computeWorktreeArtifactHash(repoDir, ['dist/'])
    expect(h1).not.toBe(h0)

    writeFileSync(join(repoDir, 'dist', 'bundle.js'), 'v2', 'utf8')
    const h2 = computeWorktreeArtifactHash(repoDir, ['dist/'])
    expect(h2).not.toBe(h1)

    // Tamper with package.json scripts
    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'true' } }, null, 2),
      'utf8',
    )
    const gate = runMechanicalGate({
      worktreePath: repoDir,
      artifactPaths: ['dist/'],
      baseline: { passed: 5, skipped: 0, failed: 0 },
      currentTests: { passed: 5, skipped: 0, failed: 0 },
    })
    expect(gate.passed).toBe(false)
    expect(gate.pathPolicy.hardBlocked.some((f) => f.path === 'package.json')).toBe(true)
  })

  it('normalizes volatile log noise, trips circuit breaker on streak/total/no-change/oscillation, and enforces DB-level blind review', () => {
    const log1 = '\x1b[31mFAIL\x1b[0m 2026-12-22T16:30:01.123Z pid=12345 127.0.0.1:51234 Duration 450ms Error: boom'
    const log2 = 'FAIL 2026-12-22T17:45:59.999Z pid=99999 127.0.0.1:62222 Duration 12ms Error: boom'
    expect(normalizeFailureFingerprint(log1)).toBe(normalizeFailureFingerprint(log2))
    expect(hashFailureFingerprint(log1)).toBe(hashFailureFingerprint(log2))

    // No code change trips immediately
    const noChange = evaluateCircuitBreaker(
      { reworkCount: 0, sameRootCauseStreak: 0, lastFailureFingerprint: null, fingerprintHistory: [], lastDiffHash: 'd1' },
      { rawFailureLog: 'Error: A', diffHash: 'd1' },
    )
    expect(noChange.tripped).toBe(true)
    expect(noChange.reason).toBe('no_code_change')

    // Oscillation A -> B -> A trips immediately
    const fpA = hashFailureFingerprint('Error: A')
    const fpB = hashFailureFingerprint('Error: B')
    const osc = evaluateCircuitBreaker(
      { reworkCount: 2, sameRootCauseStreak: 1, lastFailureFingerprint: fpB, fingerprintHistory: [fpA, fpB] },
      { rawFailureLog: 'Error: A', diffHash: 'd3' },
    )
    expect(osc.tripped).toBe(true)
    expect(osc.reason).toBe('oscillation')

    // Persist same-root-cause limit (2 rounds) in SQLite store
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const proj = store.createProject({ name: 'cb', rootPath: '/repo/cb' })
    const task = store.createTask({ projectId: proj.id, title: 'CB task' })
    store.lockSpec({ taskId: task.id, specText: 'v1', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.registerRun({
      taskId: task.id,
      specVersion: 1,
      role: 'implement',
      nodeId: 'n1',
      sessionId: 'sess-impl-db',
    })

    // DB-level blind review rejects same session EVEN WHEN implementerSessionId is omitted!
    expect(() =>
      store.registerRun({
        taskId: task.id,
        specVersion: 1,
        role: 'review',
        nodeId: 'n2',
        sessionId: 'sess-impl-db',
      }),
    ).toThrowError(/cannot share implementer session/i)

    const r1 = recordTaskFailureAttempt(store, { taskId: task.id, rawFailureLog: log1, diffHash: 'h1' })
    expect(r1.evaluation.tripped).toBe(false)
    const r2 = recordTaskFailureAttempt(store, { taskId: task.id, rawFailureLog: log2, diffHash: 'h2' })
    expect(r2.evaluation.tripped).toBe(true)
    expect(r2.evaluation.reason).toBe('same_root_cause_limit')

    const packet = buildBlindReviewPacket({
      task: r2.task,
      gateResult: runMechanicalGate({ changedPaths: ['src/app.ts'] }),
      screenshots: [
        { id: 's1', path: '/tmp/a.png', producer: 'host_probe', capturedAt: 1 },
        { id: 's2', path: '/tmp/fake.png', producer: 'ai_claimed', capturedAt: 2 },
      ],
    })
    expect(packet.screenshots.map((s) => s.id)).toEqual(['s1'])
    store.close()
  })
})
