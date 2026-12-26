import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessPool,
  MemoryOutboxWorker,
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  acquireRepoMergeLock,
  addSubstepDependency,
  bindProjectDirectory,
  claimNextMerge,
  computeFrozenContractsHash,
  computeWorktreeArtifactHash,
  createSubstep,
  createTaskBoardHttpHandler,
  createTaskWorktree,
  drainMergeQueue,
  enqueueMerge,
  evaluatePathPolicy,
  finalizeTaskAndCleanup,
  generateEvidenceBundle,
  listDeliverySignoffs,
  listMergeQueue,
  listSubsteps,
  readGitHeadSha,
  rehearseShadowMerge,
  releaseRepoMergeLock,
  runGit,
  runMechanicalGate,
  runPreflightChecks,
  submitTestingVerdict,
  updateSubstepStatus,
  upsertTaskWorktree,
  verifyEvidenceBundle,
} from '../src/index.js'

const cleanupFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initPipelineRepo(): string {
  const dir = makeTempDir('tb-pipe-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'test@local.invalid'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'tests', 'contracts'), { recursive: true })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, '.devflow'), { recursive: true })
  writeFileSync(join(dir, 'src', 'lib.ts'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(dir, 'tests', 'contracts', 'frozen.spec.ts'), 'export const frozen = true\n', 'utf8')
  writeFileSync(join(dir, 'scripts', 'check-arch.mjs'), 'console.log("ok")\n', 'utf8')
  writeFileSync(join(dir, '.devflow', 'config.json'), '{"maxFileLines":800}\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true })
  return dir
}

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolveSrv) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveSrv({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
    })
  })
}

function httpJson(
  port: number,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolveReq({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} })
        })
      },
    )
    req.on('error', rejectReq)
    if (payload) req.write(payload)
    req.end()
  })
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('R0-C Anti-Cheat Decoupling, Frozen Contracts & Tested === Merged', () => {
  it('scans tracked diff AND untracked files for anti-cheat even WITHOUT baseline/currentTests and enforces expanded HARD_BLOCK_PATTERNS', () => {
    const repoDir = initPipelineRepo()
    const dshHome = makeTempDir('tb-ac-home-')
    const wt = createTaskWorktree({
      projectRoot: repoDir,
      projectId: 'p1',
      taskId: 't-ac',
      dshHome,
    })

    // Add untracked file containing @ts-ignore and it.skip (NO baseline/currentTests passed!)
    writeFileSync(join(wt.worktreePath, 'src', 'sneaky.spec.ts'), '// @ts-ignore\nit.skip("cheat", () => {})\n', 'utf8')
    const gateUntracked = runMechanicalGate({ worktreePath: wt.worktreePath, baseRef: wt.baseHeadSha })
    expect(gateUntracked.passed).toBe(false)
    expect(gateUntracked.antiCheatViolations.some((v) => v.includes('added_ts_suppression'))).toBe(true)
    expect(gateUntracked.antiCheatViolations.some((v) => v.includes('added_test_skip_or_only'))).toBe(true)

    // Remove untracked file; add tracked diff with eslint-disable
    rmSync(join(wt.worktreePath, 'src', 'sneaky.spec.ts'))
    writeFileSync(join(wt.worktreePath, 'src', 'lib.ts'), '// eslint-disable-next-line\nexport const v = 2\n', 'utf8')
    const gateDiff = runMechanicalGate({ worktreePath: wt.worktreePath, baseRef: wt.baseHeadSha })
    expect(gateDiff.passed).toBe(false)
    expect(gateDiff.antiCheatViolations.some((v) => v.includes('added_eslint_disable'))).toBe(true)

    // Expanded HARD_BLOCK_PATTERNS
    const policy = evaluatePathPolicy([
      '.githooks/pre-commit',
      '.devflow/config.json',
      'tests/contracts/r0.spec.ts',
      'scripts/start-mobile-web.mjs',
      'plugins/dsh-task-board/scripts/build.mjs',
      'src/ok.ts',
    ])
    expect(policy.status).toBe('blocked')
    expect(policy.hardBlocked.map((f) => f.path)).toEqual([
      '.githooks/pre-commit',
      '.devflow/config.json',
      'tests/contracts/r0.spec.ts',
      'scripts/start-mobile-web.mjs',
      'plugins/dsh-task-board/scripts/build.mjs',
    ])

    // targetBaseRef binding invalidates artifact hash if main moves
    writeFileSync(join(wt.worktreePath, 'src', 'lib.ts'), 'export const v = 2\n', 'utf8')
    const hBeforeMainMove = computeWorktreeArtifactHash(wt.worktreePath, [], { targetBaseRef: 'main' })
    writeFileSync(join(repoDir, 'main-moved.txt'), 'new commit\n', 'utf8')
    expect(runGit(repoDir, ['add', 'main-moved.txt']).ok).toBe(true)
    expect(runGit(repoDir, ['commit', '-m', 'main moves']).ok).toBe(true)
    const hAfterMainMove = computeWorktreeArtifactHash(wt.worktreePath, [], { targetBaseRef: 'main' })
    expect(hAfterMainMove).not.toBe(hBeforeMainMove)

    // Frozen contracts hash changes if any contract file changes
    const fc1 = computeFrozenContractsHash(repoDir)
    expect(fc1.files.length).toBe(3)
    writeFileSync(join(repoDir, 'tests', 'contracts', 'frozen.spec.ts'), 'export const frozen = false\n', 'utf8')
    const fc2 = computeFrozenContractsHash(repoDir)
    expect(fc2.rootSha256).not.toBe(fc1.rootSha256)
  })

  it('enforces DB-bound worktreePath on HTTP gate/preflight and allowedPaths in gate/preflight', async () => {
    const repoDir = initPipelineRepo()
    const dshHome = makeTempDir('tb-dbwt-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(async () => {
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    const { project } = bindProjectDirectory(store, { name: 'DBWt', rootPath: repoDir })
    const task = store.createTask({ projectId: project.id, title: 'DB bound wt' })
    store.lockSpec({ taskId: task.id, specText: 'v1', autoQueue: true })
    const wt = createTaskWorktree({ projectRoot: repoDir, projectId: project.id, taskId: task.id, dshHome })
    upsertTaskWorktree(store, {
      taskId: task.id,
      projectId: project.id,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseHeadSha: wt.baseHeadSha,
    })

    // Forged worktreePath on HTTP gate & preflight rejected with 403
    const forgedGate = await httpJson(port, `/api/task-board/tasks/${task.id}/gate/evaluate`, {
      method: 'POST',
      body: { worktreePath: repoDir },
    })
    expect(forgedGate.status).toBe(403)
    expect(forgedGate.json.code).toBe('WORKTREE_BOUNDARY_VIOLATION')

    const forgedPf = await httpJson(port, `/api/task-board/tasks/${task.id}/preflight`, {
      method: 'POST',
      body: { mode: 'local_merge', worktreePath: repoDir },
    })
    expect(forgedPf.status).toBe(403)
    expect(forgedPf.json.code).toBe('WORKTREE_BOUNDARY_VIOLATION')

    // allowedPaths violation caught by gate and preflight
    writeFileSync(join(wt.worktreePath, 'outside.txt'), 'nope\n', 'utf8')
    const gateViolation = runMechanicalGate({
      worktreePath: wt.worktreePath,
      baseRef: wt.baseHeadSha,
      allowedPaths: ['src/'],
    })
    expect(gateViolation.passed).toBe(false)
    expect(gateViolation.violations.some((v) => v.includes('outside.txt'))).toBe(true)

    const pfViolation = runPreflightChecks(store, {
      taskId: task.id,
      mode: 'local_merge',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      allowedPaths: ['src/'],
    })
    expect(pfViolation.artifactHygiene.ok).toBe(false)
    expect(pfViolation.blockers.some((b) => b.code === 'HYGIENE_VIOLATION')).toBe(true)
  })
})

describe('R0-C Shadow Merge Rehearsal, Lease TTL Recovery, Evidence Bundle, Signoffs & Merge Queue', () => {
  it('rehearses shadow merge cleanly without mutating main, detects conflicts, and auto-recovers expired merge lock leases', async () => {
    let now = 5_000_000
    const repoDir = initPipelineRepo()
    const dshHome = makeTempDir('tb-shadow-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome, now: () => now })
    cleanupFns.push(() => store.close())

    const { project } = bindProjectDirectory(store, { name: 'Shadow', rootPath: repoDir })
    const task = store.createTask({ projectId: project.id, title: 'Shadow feature' })
    const wt = createTaskWorktree({ projectRoot: repoDir, projectId: project.id, taskId: task.id, dshHome })

    writeFileSync(join(wt.worktreePath, 'src', 'feature.ts'), 'export const feature = 42\n', 'utf8')
    expect(runGit(wt.worktreePath, ['add', 'src/feature.ts']).ok).toBe(true)
    expect(runGit(wt.worktreePath, ['commit', '-m', 'add feature']).ok).toBe(true)

    const mainHeadBefore = readGitHeadSha(repoDir)
    const rehearsal = await rehearseShadowMerge({
      projectRoot: repoDir,
      baseBranch: 'main',
      branchName: wt.branchName,
      dshHome,
      commands: [
        {
          name: 'verify-feature-present',
          command: process.execPath,
          args: ['-e', 'const fs=require("node:fs"); console.log(fs.readFileSync("src/feature.ts","utf8").trim())'],
        },
      ],
    })
    expect(rehearsal.ok).toBe(true)
    expect(rehearsal.mergedCleanly).toBe(true)
    expect(rehearsal.shadowCleanedUp).toBe(true)
    expect(rehearsal.commandResults[0]?.exitCode).toBe(0)
    expect(rehearsal.commandResults[0]?.stdout).toContain('export const feature = 42')
    // Real main worktree MUST remain completely untouched!
    expect(readGitHeadSha(repoDir)).toBe(mainHeadBefore)
    expect(existsSync(join(repoDir, 'src', 'feature.ts'))).toBe(false)

    // Conflicting shadow merge rehearsal cleans up shadow dir AND reports shadowCleanedUp: true (P1-12)
    const conflictTask = store.createTask({ projectId: project.id, title: 'Conflict feature' })
    const conflictWt = createTaskWorktree({
      projectRoot: repoDir,
      projectId: project.id,
      taskId: conflictTask.id,
      dshHome,
    })
    writeFileSync(join(conflictWt.worktreePath, 'src', 'lib.ts'), 'export const v = 999\n', 'utf8')
    expect(runGit(conflictWt.worktreePath, ['add', 'src/lib.ts']).ok).toBe(true)
    expect(runGit(conflictWt.worktreePath, ['commit', '-m', 'conflict on branch']).ok).toBe(true)
    writeFileSync(join(repoDir, 'src', 'lib.ts'), 'export const v = 123\n', 'utf8')
    expect(runGit(repoDir, ['add', 'src/lib.ts']).ok).toBe(true)
    expect(runGit(repoDir, ['commit', '-m', 'conflict on main']).ok).toBe(true)

    const conflictRehearsal = await rehearseShadowMerge({
      projectRoot: repoDir,
      baseBranch: 'main',
      branchName: conflictWt.branchName,
      dshHome,
    })
    expect(conflictRehearsal.ok).toBe(false)
    expect(conflictRehearsal.mergedCleanly).toBe(false)
    expect(conflictRehearsal.shadowCleanedUp).toBe(true)

    // Expired repo_merge_locks lease TTL auto-recovers
    const l1 = acquireRepoMergeLock(store, repoDir, 'stale_task', { leaseTtlMs: 2_000 })
    expect(() => acquireRepoMergeLock(store, repoDir, 'new_task')).toThrow(/held by task/i)
    now += 3_000
    const l2 = acquireRepoMergeLock(store, repoDir, 'new_task', { leaseTtlMs: 5_000 })
    expect(l2.holderId).not.toBe(l1.holderId)
    releaseRepoMergeLock(store, repoDir, l2.holderId)
  })

  it('generates tamper-evident pre-merge evidence bundles, detects tampering, records signoffs, and drains priority-FIFO merge queue', async () => {
    const repoDir = initPipelineRepo()
    const dshHome = makeTempDir('tb-ev-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    const outbox = new MemoryOutboxWorker(store, { transport: { async send() { return { ok: true } } } })
    const pm = new PreviewManager(store, { dshHome })
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      outboxWorker: outbox,
      previewManager: pm,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(async () => {
      outbox.stop()
      await pm.stop()
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    const { project } = bindProjectDirectory(store, { name: 'EvidenceProj', rootPath: repoDir })
    const t1 = store.createTask({ projectId: project.id, title: 'Feature A' })
    const t2 = store.createTask({ projectId: project.id, title: 'Feature B (urgent)' })
    store.lockSpec({ taskId: t1.id, specText: 'spec A', autoQueue: true })
    store.lockSpec({ taskId: t2.id, specText: 'spec B', autoQueue: true })
    store.claimTask({ taskId: t1.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.transitionStage({ taskId: t1.id, toStage: 'verifying' })
    store.transitionStage({ taskId: t1.id, toStage: 'testing' })

    const wt1 = createTaskWorktree({ projectRoot: repoDir, projectId: project.id, taskId: t1.id, dshHome })
    upsertTaskWorktree(store, {
      taskId: t1.id,
      projectId: project.id,
      worktreePath: wt1.worktreePath,
      branchName: wt1.branchName,
      baseHeadSha: wt1.baseHeadSha,
    })
    writeFileSync(join(wt1.worktreePath, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    expect(runGit(wt1.worktreePath, ['add', 'src/a.ts']).ok).toBe(true)
    expect(runGit(wt1.worktreePath, ['commit', '-m', 'add a']).ok).toBe(true)

    const shotDir = join(dshHome, 'task-board', 'shots')
    mkdirSync(shotDir, { recursive: true })
    const shotPath = join(shotDir, 'ui.png')
    writeFileSync(shotPath, 'PNG_DEMO', 'utf8')

    const { bundleDir, manifest } = generateEvidenceBundle(store, {
      taskId: t1.id,
      dshHome,
      commandResults: [
        { name: 'typecheck', command: 'tsc', args: ['--noEmit'], exitCode: 0, timedOut: false, durationMs: 120, stdout: 'ok', stderr: '' },
      ],
      screenshots: [{ id: 's1', path: shotPath, producer: 'host_probe', capturedAt: Date.now() }],
    })
    expect(manifest.rootSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.frozenContractsHash).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.baseHeadSha).toBe(wt1.baseHeadSha)
    expect(manifest.branchHeadSha).toBe(readGitHeadSha(wt1.worktreePath))
    expect(verifyEvidenceBundle(bundleDir).valid).toBe(true)

    // HTTP GET /evidence + POST /signoff
    const evGet = await httpJson(port, `/api/task-board/tasks/${t1.id}/evidence`)
    expect(evGet.status).toBe(200)
    expect((evGet.json.verification as { valid: boolean }).valid).toBe(true)

    // Mismatched rootSha256 rejected with 409 EVIDENCE_INTEGRITY_FAILED
    const badSignoff = await httpJson(port, `/api/task-board/tasks/${t1.id}/signoff`, {
      method: 'POST',
      body: { verdict: 'approved', bundleRootSha256: '0'.repeat(64), actor: 'owner' },
    })
    expect(badSignoff.status).toBe(409)
    expect(badSignoff.json.code).toBe('EVIDENCE_INTEGRITY_FAILED')

    // Valid signoff succeeds and persists
    const okSignoff = await httpJson(port, `/api/task-board/tasks/${t1.id}/signoff`, {
      method: 'POST',
      body: { verdict: 'approved', bundleRootSha256: manifest.rootSha256, actor: 'owner', device: 'desktop', viewport: '1440x900' },
    })
    expect(okSignoff.status).toBe(201)

    // submitTestingVerdict also records signoff referencing on-disk evidence bundle
    const tv = submitTestingVerdict(store, {
      taskId: t1.id,
      verdict: 'approve_local_merge',
      items: [{ id: 'a1', label: 'works', status: 'passed' }],
      dshHome,
    })
    expect(tv.signoffId).toBeGreaterThan(0)
    expect(listDeliverySignoffs(store, t1.id, 1).length).toBe(2)

    // Tampering with changes.diff is detected immediately
    writeFileSync(join(bundleDir, 'changes.diff'), 'TAMPERED\n', 'utf8')
    const tampered = verifyEvidenceBundle(bundleDir)
    expect(tampered.valid).toBe(false)
    expect(tampered.mismatches.some((m) => m.includes('changes.diff'))).toBe(true)

    // P1-7 fail-closed: tampered bundle blocks BOTH POST /signoff AND submitTestingVerdict approval!
    const tamperedHttpSignoff = await httpJson(port, `/api/task-board/tasks/${t1.id}/signoff`, {
      method: 'POST',
      body: { verdict: 'approved', bundleRootSha256: manifest.rootSha256, actor: 'owner' },
    })
    expect(tamperedHttpSignoff.status).toBe(409)
    expect(tamperedHttpSignoff.json.code).toBe('EVIDENCE_INTEGRITY_FAILED')

    expect(() =>
      submitTestingVerdict(store, {
        taskId: t1.id,
        verdict: 'approve_local_merge',
        items: [{ id: 'a1', label: 'works', status: 'passed' }],
        dshHome,
      }),
    ).toThrow(/integrity check/i)

    // P1-7 fail-closed: missing evidence bundle on disk rejects POST /signoff and explicit bundleRootSha256 verdict!
    store.claimTask({ taskId: t2.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.transitionStage({ taskId: t2.id, toStage: 'verifying' })
    store.transitionStage({ taskId: t2.id, toStage: 'testing' })
    const missingHttpSignoff = await httpJson(port, `/api/task-board/tasks/${t2.id}/signoff`, {
      method: 'POST',
      body: { verdict: 'approved', bundleRootSha256: 'a'.repeat(64), actor: 'owner' },
    })
    expect(missingHttpSignoff.status).toBe(409)
    expect(missingHttpSignoff.json.code).toBe('EVIDENCE_INTEGRITY_FAILED')

    expect(() =>
      submitTestingVerdict(store, {
        taskId: t2.id,
        verdict: 'approve_local_merge',
        items: [{ id: 'a1', label: 'works', status: 'passed' }],
        bundleRootSha256: 'a'.repeat(64),
        dshHome,
      }),
    ).toThrow(/Evidence bundle missing/i)

    // Mismatched bundleRootSha256 on valid bundle also rejected in submitTestingVerdict
    const { manifest: m2 } = generateEvidenceBundle(store, { taskId: t2.id, dshHome })
    expect(() =>
      submitTestingVerdict(store, {
        taskId: t2.id,
        verdict: 'approve_pr',
        items: [{ id: 'a1', label: 'works', status: 'passed' }],
        bundleRootSha256: 'b'.repeat(64),
        dshHome,
      }),
    ).toThrow(/does not match/i)
    const okTv2 = submitTestingVerdict(store, {
      taskId: t2.id,
      verdict: 'approve_pr',
      items: [{ id: 'a1', label: 'works', status: 'passed' }],
      bundleRootSha256: m2.rootSha256,
      dshHome,
    })
    expect(okTv2.signoffId).toBeGreaterThan(0)

    // Screenshot outside allowed root is rejected on finalizeTaskAndCleanup
    const evilShotDir = makeTempDir('tb-evil-shot-')
    const evilShot = join(evilShotDir, 'stolen.png')
    writeFileSync(evilShot, 'STOLEN', 'utf8')
    await expect(
      finalizeTaskAndCleanup(
        { store, previewManager: pm, outboxWorker: outbox, dshHome },
        {
          taskId: t1.id,
          mode: 'cancelled',
          screenshots: [{ id: 'x1', path: evilShot, producer: 'host_probe', capturedAt: Date.now() }],
        },
      ),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'WORKTREE_BOUNDARY_VIOLATION' })

    // Priority-FIFO merge queue: higher priority drains first, ties break by FIFO id ASC
    const q1 = enqueueMerge(store, { repoRoot: repoDir, taskId: t1.id, branchName: wt1.branchName, baseBranch: 'main', priority: 1 })
    const q2 = enqueueMerge(store, { repoRoot: repoDir, taskId: t2.id, branchName: 'task/p/b', baseBranch: 'main', priority: 10 })
    expect(listMergeQueue(store, { repoRoot: repoDir }).map((i) => i.taskId)).toEqual([t2.id, t1.id])
    const claimed = claimNextMerge(store, repoDir)
    expect(claimed?.id).toBe(q2.id)

    // Drain remaining item cleanly
    const drained = await drainMergeQueue(store, {
      repoRoot: repoDir,
      executor: async () => ({ ok: true }),
    })
    expect(drained.mergedTaskIds).toEqual([t1.id])
    expect(listMergeQueue(store, { repoRoot: repoDir, state: 'merged' }).map((i) => i.id)).toEqual([q1.id])
  })

  it('executes real HTTP POST /merge-queue/drain local_merge end-to-end without repo_merge_locks self-deadlock (P0-3)', async () => {
    const repoDir = initPipelineRepo()
    const dshHome = makeTempDir('tb-drain-e2e-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    const outbox = new MemoryOutboxWorker(store, { transport: { async send() { return { ok: true } } } })
    const pm = new PreviewManager(store, { dshHome })
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      outboxWorker: outbox,
      previewManager: pm,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(async () => {
      outbox.stop()
      await pm.stop()
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    const { project } = bindProjectDirectory(store, { name: 'DrainE2E', rootPath: repoDir })
    const t1 = store.createTask({ projectId: project.id, title: 'Drain Feature 1' })
    const t2 = store.createTask({ projectId: project.id, title: 'Drain Feature 2' })
    for (const t of [t1, t2]) {
      store.lockSpec({ taskId: t.id, specText: `spec ${t.id}`, autoQueue: true })
      store.claimTask({ taskId: t.id, nodeId: 'n1', expectedSpecVersion: 1 })
      store.transitionStage({ taskId: t.id, toStage: 'verifying' })
      store.transitionStage({ taskId: t.id, toStage: 'testing' })
    }

    const wt1 = createTaskWorktree({ projectRoot: repoDir, projectId: project.id, taskId: t1.id, dshHome })
    writeFileSync(join(wt1.worktreePath, 'src', 'drain1.ts'), 'export const d1 = 1\n', 'utf8')
    expect(runGit(wt1.worktreePath, ['add', 'src/drain1.ts']).ok).toBe(true)
    expect(runGit(wt1.worktreePath, ['commit', '-m', 'add drain1']).ok).toBe(true)
    upsertTaskWorktree(store, {
      taskId: t1.id,
      projectId: project.id,
      worktreePath: wt1.worktreePath,
      branchName: wt1.branchName,
      baseHeadSha: wt1.baseHeadSha,
      lastArtifactHash: computeWorktreeArtifactHash(wt1.worktreePath),
    })

    const wt2 = createTaskWorktree({ projectRoot: repoDir, projectId: project.id, taskId: t2.id, dshHome })
    writeFileSync(join(wt2.worktreePath, 'src', 'drain2.ts'), 'export const d2 = 2\n', 'utf8')
    expect(runGit(wt2.worktreePath, ['add', 'src/drain2.ts']).ok).toBe(true)
    expect(runGit(wt2.worktreePath, ['commit', '-m', 'add drain2']).ok).toBe(true)
    upsertTaskWorktree(store, {
      taskId: t2.id,
      projectId: project.id,
      worktreePath: wt2.worktreePath,
      branchName: wt2.branchName,
      baseHeadSha: wt2.baseHeadSha,
      lastArtifactHash: computeWorktreeArtifactHash(wt2.worktreePath),
    })

    // Fail-closed: bogus heldMergeLockHolderId rejected by BOTH runPreflightChecks and finalizeTaskAndCleanup
    const badPf = runPreflightChecks(store, {
      taskId: t1.id,
      mode: 'local_merge',
      worktreePath: wt1.worktreePath,
      branchName: wt1.branchName,
      heldMergeLockHolderId: 'lock_forged',
    })
    expect(badPf.mergeMutex.ok).toBe(false)
    expect(badPf.blockers.some((b) => b.code === 'MERGE_LOCK_HELD')).toBe(true)
    await expect(
      finalizeTaskAndCleanup(
        { store, previewManager: pm, outboxWorker: outbox, dshHome },
        {
          taskId: t1.id,
          mode: 'local_merge',
          worktreePath: wt1.worktreePath,
          branchName: wt1.branchName,
          heldMergeLockHolderId: 'lock_forged',
        },
      ),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'MERGE_LOCK_HELD' })

    // Enqueue both tasks via HTTP and drain via real HTTP POST /merge-queue/drain
    expect(
      (await httpJson(port, '/api/task-board/merge-queue', {
        method: 'POST',
        body: { taskId: t1.id, priority: 1 },
      })).status,
    ).toBe(201)
    expect(
      (await httpJson(port, '/api/task-board/merge-queue', {
        method: 'POST',
        body: { taskId: t2.id, priority: 5 },
      })).status,
    ).toBe(201)

    const drainRes = await httpJson(port, '/api/task-board/merge-queue/drain', {
      method: 'POST',
      body: { projectId: project.id },
    })
    expect(drainRes.status).toBe(200)
    expect(drainRes.json.processed).toBe(2)
    expect(drainRes.json.failedItems).toEqual([])
    expect(drainRes.json.mergedTaskIds).toEqual([t2.id, t1.id])

    // Both branches truly merged into main, tasks transitioned to done, worktrees removed, lock released!
    expect(existsSync(join(repoDir, 'src', 'drain1.ts'))).toBe(true)
    expect(existsSync(join(repoDir, 'src', 'drain2.ts'))).toBe(true)
    expect(store.getTask(t1.id)?.stage).toBe('done')
    expect(store.getTask(t2.id)?.stage).toBe('done')
    expect(existsSync(wt1.worktreePath)).toBe(false)
    expect(existsSync(wt2.worktreePath)).toBe(false)
    const afterLock = acquireRepoMergeLock(store, repoDir, 'post_drain_check')
    releaseRepoMergeLock(store, repoDir, afterLock.holderId)
  })
})

describe('R0-C Substep DAG Cycle Detection, SpecVersion Guard & Join Barrier', () => {
  it('forbids write_code at specVersion=0, blocks cycles, enforces upstream dependency order & join barrier', () => {
    const repoDir = initPipelineRepo()
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    cleanupFns.push(() => store.close())

    const { project } = bindProjectDirectory(store, { name: 'DAG', rootPath: repoDir })
    const task = store.createTask({ projectId: project.id, title: 'DAG task' })

    // write_code forbidden when specVersion === 0
    expect(() =>
      createSubstep(store, { taskId: task.id, title: 'Early code', mode: 'serial', kind: 'write_code' }),
    ).toThrow(/before locking spec/i)

    // research substep IS allowed at specVersion === 0
    const sResearch = createSubstep(store, { taskId: task.id, title: 'Explore', mode: 'serial', kind: 'research' })
    expect(sResearch.kind).toBe('research')

    // Lock spec -> create write_code DAG: sA -> sB -> sC
    store.lockSpec({ taskId: task.id, specText: 'v1 spec', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'n1', expectedSpecVersion: 1 })

    const sA = createSubstep(store, {
      taskId: task.id,
      title: 'Step A',
      mode: 'parallel',
      kind: 'write_code',
      allowedPaths: ['src/a.ts'],
      dependsOnSubstepIds: [sResearch.id],
    })
    const sB = createSubstep(store, {
      taskId: task.id,
      title: 'Step B',
      mode: 'parallel',
      kind: 'write_code',
      allowedPaths: ['src/b.ts'],
      dependsOnSubstepIds: [sA.id],
    })
    expect(listSubsteps(store, task.id).find((s) => s.id === sB.id)?.dependsOnSubstepIds).toEqual([sA.id])

    // Multi-hop cycle (sResearch -> sB -> sA -> sResearch) rejected with SUBSTEP_CYCLE_DETECTED
    expect(() => addSubstepDependency(store, sResearch.id, sB.id)).toThrow(/cycle detected/i)

    // Cannot start sB before sA passes
    expect(() => updateSubstepStatus(store, sB.id, 'running')).toThrow(/unsatisfied upstream dependencies/i)

    // Join barrier blocks developing -> verifying while substeps are unfinished
    expect(() => store.transitionStage({ taskId: task.id, toStage: 'verifying' })).toThrow(/unfinished or stale substep/i)

    // Complete all substeps in topological order -> join barrier passes!
    updateSubstepStatus(store, sResearch.id, 'passed')
    updateSubstepStatus(store, sA.id, 'passed')
    updateSubstepStatus(store, sB.id, 'passed')
    expect(store.transitionStage({ taskId: task.id, toStage: 'verifying' }).stage).toBe('verifying')

    // Stale substep blocks verifying -> ... -> done
    store.transitionStage({ taskId: task.id, toStage: 'testing' })
    store.writeControlTx((db) => {
      db.prepare('UPDATE task_substeps SET stale = 1 WHERE id = ?;').run(sB.id)
    })
    expect(() => store.transitionStage({ taskId: task.id, toStage: 'done' })).toThrow(/unfinished or stale substep/i)
  })
})
