import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  assertPrPushAllowed,
  bindProjectDirectory,
  computeWorktreeArtifactHash,
  createTaskBoardHttpHandler,
  createTaskWorktree,
  finalizeTaskAndCleanup,
  listPendingCleanups,
  readGitHeadSha,
  reclaimPendingCleanups,
  releaseRepoMergeLock,
  runGit,
  runPreflightChecks,
  submitTestingVerdict,
} from '../src/index.js'

const cleanupFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initRepoWithOrigin(): { repoDir: string; originDir: string; baseBranch: string } {
  const originDir = makeTempDir('tb-origin-')
  const repoDir = makeTempDir('tb-repo-')
  expect(runGit(originDir, ['init', '--bare']).ok).toBe(true)
  expect(runGit(repoDir, ['init', '-b', 'main']).ok).toBe(true)
  expect(runGit(repoDir, ['config', 'user.email', 'test@example.com']).ok).toBe(true)
  expect(runGit(repoDir, ['config', 'user.name', 'Test User']).ok).toBe(true)
  writeFileSync(join(repoDir, 'app.txt'), 'line1\nline2\n', 'utf8')
  writeFileSync(join(repoDir, '.gitignore'), 'shared_deps\n', 'utf8')
  expect(runGit(repoDir, ['add', 'app.txt', '.gitignore']).ok).toBe(true)
  expect(runGit(repoDir, ['commit', '-m', 'init']).ok).toBe(true)
  expect(runGit(repoDir, ['remote', 'add', 'origin', originDir]).ok).toBe(true)
  expect(runGit(repoDir, ['push', '-u', 'origin', 'main']).ok).toBe(true)
  return { repoDir, originDir, baseBranch: 'main' }
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Testing verdicts, 5 Pre-flight checks & strict 6-step cleanup', () => {
  it('enforces testing verdict rules (unchecked allowed, issue blocks approve, partial_pass freezes passed items & preserves feedback)', () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    cleanupFns.push(() => store.close())
    const proj = store.createProject({ name: 'verdict', rootPath: '/repo/verdict' })
    const task = store.createTask({ projectId: proj.id, title: 'Verdict task' })
    store.lockSpec({ taskId: task.id, specText: 'spec v1', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.transitionStage({ taskId: task.id, toStage: 'verifying' })
    store.transitionStage({ taskId: task.id, toStage: 'testing' })

    // Unchecked `pending` items do NOT block approve
    const okApprove = submitTestingVerdict(store, {
      taskId: task.id,
      verdict: 'approve_local_merge',
      items: [{ id: 'a1', label: 'Login works', status: 'pending' }],
    })
    expect(okApprove.verdict).toBe('approve_local_merge')

    // Any `issue` item hard-blocks approve
    expect(() =>
      submitTestingVerdict(store, {
        taskId: task.id,
        verdict: 'approve_local_merge',
        items: [
          { id: 'a1', label: 'Login works', status: 'passed' },
          { id: 'a2', label: 'Export CSV', status: 'issue', note: 'Empty file' },
        ],
      }),
    ).toThrow(/marked as issue/i)

    // partial_pass freezes passed IDs and appends complete feedback + attachments
    const partial = submitTestingVerdict(store, {
      taskId: task.id,
      verdict: 'partial_pass',
      items: [
        { id: 'a1', label: 'Login works', status: 'passed' },
        { id: 'a2', label: 'Export CSV', status: 'issue', note: 'Empty file' },
      ],
      note: 'Fix CSV header row',
      attachments: ['shot-1.png'],
      device: 'mobile',
      viewport: '390x844',
      round: 2,
      artifactHash: '123456abcdef',
    })
    expect(partial.stage).toBe('developing')
    expect(partial.mustPreserveItemIds).toEqual(['a1'])
    const msgs = store.listMessages(task.id)
    expect(msgs[0]?.content).toContain('Empty file')
    expect(msgs[0]?.content).toContain('Fix CSV header row')
    expect(msgs[0]?.attachments).toEqual(['shot-1.png'])
    expect(store.getTask(task.id)?.reworkCount).toBe(0) // separate from auto rework

    // reject_spec bumps specVersion back to confirm
    store.transitionStage({ taskId: task.id, toStage: 'verifying' })
    store.transitionStage({ taskId: task.id, toStage: 'testing' })
    const rejSpec = submitTestingVerdict(store, {
      taskId: task.id,
      verdict: 'reject_spec',
      items: [{ id: 'a2', label: 'Export CSV', status: 'issue', note: 'Need XLSX instead' }],
      note: 'Change format to XLSX',
    })
    expect(rejSpec.stage).toBe('confirm')
    expect(rejSpec.specVersion).toBe(2)
  })

  it('runs all 5 Pre-flight checks on a real Git repo (dirty, ahead/behind, merge-tree conflict, hash mismatch, mutex)', () => {
    const { repoDir } = initRepoWithOrigin()
    const dshHome = makeTempDir('tb-pf-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    cleanupFns.push(() => store.close())

    const { project } = bindProjectDirectory(store, { name: 'PF', rootPath: repoDir })
    const task = store.createTask({ projectId: project.id, title: 'Preflight task' })
    const wt = createTaskWorktree({
      projectRoot: repoDir,
      projectId: project.id,
      taskId: task.id,
      dshHome,
    })

    // Commit a change on the task branch
    writeFileSync(join(wt.worktreePath, 'app.txt'), 'line1\nTASK_CHANGE\n', 'utf8')
    expect(runGit(wt.worktreePath, ['add', 'app.txt']).ok).toBe(true)
    expect(runGit(wt.worktreePath, ['commit', '-m', 'task change']).ok).toBe(true)
    const testedHash = computeWorktreeArtifactHash(wt.worktreePath)

    // Advance local main by 2 commits ahead of origin/main
    writeFileSync(join(repoDir, 'extra1.txt'), 'e1\n', 'utf8')
    expect(runGit(repoDir, ['add', 'extra1.txt']).ok).toBe(true)
    expect(runGit(repoDir, ['commit', '-m', 'ahead 1']).ok).toBe(true)
    writeFileSync(join(repoDir, 'app.txt'), 'line1\nMAIN_CONFLICT\n', 'utf8')
    expect(runGit(repoDir, ['add', 'app.txt']).ok).toBe(true)
    expect(runGit(repoDir, ['commit', '-m', 'ahead 2 conflict']).ok).toBe(true)

    // Add dirty file in main worktree
    writeFileSync(join(repoDir, 'dirty.tmp'), 'wip', 'utf8')

    // Run Pre-flight for pr_open without chosenBaseline -> catches dirty, ahead=2, conflict
    const rPr = runPreflightChecks(store, {
      taskId: task.id,
      mode: 'pr_open',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      expectedArtifactHash: testedHash,
    })
    expect(rPr.dirtyMainWorktree.ok).toBe(false)
    expect(rPr.dirtyMainWorktree.dirtyCount).toBe(1)
    expect(rPr.canLocalAutoMerge).toBe(false)
    expect(rPr.aheadBehind.ahead).toBe(2)
    expect(rPr.aheadBehind.requiresBaselineChoice).toBe(true)
    expect(rPr.mergeTree.hasConflicts).toBe(true)
    expect(rPr.mergeTree.conflictedFiles).toContain('app.txt')
    expect(rPr.blockers.some((b) => b.code === 'BASELINE_CHOICE_REQUIRED')).toBe(true)
    expect(rPr.rollbackTemplate).toBe('git revert -m 1 <mergeCommitSha>')

    // Against origin/main baseline there is NO conflict!
    const rOrigin = runPreflightChecks(store, {
      taskId: task.id,
      mode: 'pr_open',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      chosenBaseline: 'origin_base',
      expectedArtifactHash: testedHash,
    })
    expect(rOrigin.mergeTree.ok).toBe(true)
    expect(rOrigin.mergeTree.hasConflicts).toBe(false)
    expect(rOrigin.canOpenPr).toBe(true)

    // Post-test edit triggers ARTIFACT_HASH_MISMATCH
    writeFileSync(join(wt.worktreePath, 'tamper.txt'), 'sneaky', 'utf8')
    const rTamper = runPreflightChecks(store, {
      taskId: task.id,
      mode: 'pr_open',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      chosenBaseline: 'origin_base',
      expectedArtifactHash: testedHash,
    })
    expect(rTamper.artifactHygiene.hashMatched).toBe(false)
    expect(rTamper.blockers.some((b) => b.code === 'ARTIFACT_HASH_MISMATCH')).toBe(true)

    // Per-repo merge mutex rejects concurrent holder
    const lock = acquireRepoMergeLock(store, repoDir, 'other_task')
    const rLocked = runPreflightChecks(store, {
      taskId: task.id,
      mode: 'local_merge',
      branchName: wt.branchName,
    })
    expect(rLocked.mergeMutex.ok).toBe(false)
    expect(rLocked.blockers.some((b) => b.code === 'MERGE_LOCK_HELD')).toBe(true)
    releaseRepoMergeLock(store, repoDir, lock.holderId)

    // Force push is hard-blocked
    expect(() => assertPrPushAllowed({ force: true })).toThrow(/force push/i)
  })

  it('executes strict 6-step cleanup, preserves host_probe screenshots & junction target, and recovers cleanup_pending', async () => {
    const { repoDir } = initRepoWithOrigin()
    const dshHome = makeTempDir('tb-fin-home-')
    const shotDir = join(dshHome, 'task-board', 'screenshots')
    mkdirSync(shotDir, { recursive: true })
    const junctionTarget = makeTempDir('tb-jtarget-')
    const shotFile = join(shotDir, 'proof.png')
    writeFileSync(shotFile, 'PNG_BYTES', 'utf8')
    writeFileSync(join(junctionTarget, 'keep.txt'), 'SAFE_TARGET', 'utf8')

    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const outbox = new MemoryOutboxWorker(store, {
      transport: { async send() { return { ok: false, error: 'memd offline' } } },
    })
    const pm = new PreviewManager(store, { dshHome })
    cleanupFns.push(async () => {
      outbox.stop()
      await pm.stop()
      store.close()
    })

    const { project } = bindProjectDirectory(store, { name: 'Fin', rootPath: repoDir })
    const task = store.createTask({ projectId: project.id, title: 'Finalize task' })
    store.lockSpec({ taskId: task.id, specText: 'v1', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.transitionStage({ taskId: task.id, toStage: 'verifying' })
    store.transitionStage({ taskId: task.id, toStage: 'testing' })

    const wt = createTaskWorktree({
      projectRoot: repoDir,
      projectId: project.id,
      taskId: task.id,
      dshHome,
    })
    writeFileSync(join(wt.worktreePath, 'feature.txt'), 'done\n', 'utf8')
    expect(runGit(wt.worktreePath, ['add', 'feature.txt']).ok).toBe(true)
    expect(runGit(wt.worktreePath, ['commit', '-m', 'add feature']).ok).toBe(true)
    const hash = computeWorktreeArtifactHash(wt.worktreePath)
    // Add NTFS junction inside worktree (must NOT delete junctionTarget!)
    const jLink = join(wt.worktreePath, 'shared_deps')
    try {
      symlinkSync(junctionTarget, jLink, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // Ignore if environment disallows links
    }

    await pm.registerPreview({ taskId: task.id, kind: 'web_app', staticDir: wt.worktreePath })

    // Simulate pr_open retains worktree
    const taskPr = store.createTask({ projectId: project.id, title: 'PR task' })
    store.lockSpec({ taskId: taskPr.id, specText: 'v1', autoQueue: true })
    store.claimTask({ taskId: taskPr.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.transitionStage({ taskId: taskPr.id, toStage: 'verifying' })
    store.transitionStage({ taskId: taskPr.id, toStage: 'testing' })
    const prFin = await finalizeTaskAndCleanup(
      { store, previewManager: pm, outboxWorker: outbox, dshHome },
      { taskId: taskPr.id, mode: 'pr_open', prUrl: 'https://github.com/org/repo/pull/1' },
    )
    expect(prFin.finalStage).toBe('pr_open')
    expect(prFin.worktreeCleanupStatus).toBe('retained_for_pr')

    // P1-13: local_merge rejects when project.rootPath is checked out on a different branch than baseBranch
    expect(runGit(repoDir, ['checkout', '-b', 'unrelated-branch']).ok).toBe(true)
    const wrongBranchHeadBefore = readGitHeadSha(repoDir)
    await expect(
      finalizeTaskAndCleanup(
        { store, previewManager: pm, outboxWorker: outbox, dshHome },
        {
          taskId: task.id,
          mode: 'local_merge',
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          baseBranch: 'main',
          expectedArtifactHash: hash,
        },
      ),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'PREFLIGHT_BLOCKED' })
    expect(readGitHeadSha(repoDir)).toBe(wrongBranchHeadBefore)
    expect(runGit(repoDir, ['checkout', 'main']).ok).toBe(true)

    // Local merge with simulated Windows lock records pending_cleanups, then recovers
    const lockedRes = await finalizeTaskAndCleanup(
      { store, previewManager: pm, outboxWorker: outbox, dshHome },
      {
        taskId: task.id,
        mode: 'local_merge',
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        expectedArtifactHash: hash,
        screenshots: [{ id: 's1', path: shotFile, producer: 'host_probe', capturedAt: Date.now() }],
        removeWorktreeFn: () => ({
          removed: false,
          status: 'cleanup_pending',
          detachedJunctions: [],
          error: 'EBUSY: resource busy or locked',
        }),
      },
    )
    expect(lockedRes.cleanupStepsExecuted).toEqual([
      'merge_or_pr',
      'stop_previews',
      'enqueue_outbox_archive',
      'preserve_archive_bundle',
      'detach_ntfs_junctions',
      'remove_worktree',
    ])
    expect(lockedRes.finalStage).toBe('done')
    expect(lockedRes.mergeCommitSha).toBe(readGitHeadSha(repoDir))
    expect(lockedRes.rollbackCommand).toBe(`git revert -m 1 ${lockedRes.mergeCommitSha}`)
    expect(lockedRes.stoppedPreviewIds.length).toBe(1)
    expect(lockedRes.preservedScreenshots.length).toBe(1)
    expect(existsSync(lockedRes.preservedScreenshots[0]!)).toBe(true)
    expect(listPendingCleanups(store).length).toBe(1)

    // Reclaim pending cleanup with real removeTaskWorktree -> removes worktree & preserves junction target!
    const reclaimed = reclaimPendingCleanups(store, { dshHome })
    expect(reclaimed.reclaimedIds.length).toBe(1)
    expect(listPendingCleanups(store).length).toBe(0)
    expect(existsSync(wt.worktreePath)).toBe(false)
    expect(existsSync(join(junctionTarget, 'keep.txt'))).toBe(true)
    expect(existsSync(lockedRes.preservedScreenshots[0]!)).toBe(true)
  })

  it('exposes Slice 3 HTTP control-plane routes end-to-end', async () => {
    const dshHome = makeTempDir('tb-http3-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const outboxWorker = new MemoryOutboxWorker(store, {
      transport: { async send() { return { ok: false, error: 'offline' } } },
    })
    const previewManager = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })
    cleanupFns.push(async () => {
      await previewManager.stop()
      outboxWorker.stop()
      harnessPool.stop()
      bus.disposeAll()
      store.close()
    })

    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      previewManager,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const server = http.createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    cleanupFns.push(() => new Promise<void>((r) => server.close(() => r())))
    const port = (server.address() as { port: number }).port

    const post = async (path: string, body: unknown) => {
      const payload = JSON.stringify(body)
      return new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
          },
        )
        req.on('error', reject)
        req.write(payload)
        req.end()
      })
    }

    const projDir = makeTempDir('tb-http3-proj-')
    mkdirSync(projDir, { recursive: true })
    const runnerScript = join(projDir, 'hello.mjs')
    writeFileSync(runnerScript, 'console.log("hi:" + process.argv.slice(2).join("|"))\n', 'utf8')
    const pRes = await post('/api/task-board/projects', { name: 'H3', rootPath: projDir, isGitRepo: false })
    const projectId = (pRes.json.project as { id: string }).id
    const tRes = await post('/api/task-board/tasks', { projectId, title: 'CLI preview' })
    const taskId = (tRes.json.task as { id: string }).id

    const prevRes = await post('/api/task-board/previews', {
      taskId,
      kind: 'cli_or_api',
      runnerSchema: { title: 'Hello', fields: [{ name: 'name', label: 'Name', type: 'string', required: true }] },
      metadata: {
        executable: process.execPath,
        baseArgs: [runnerScript],
        cwd: projDir,
      },
    })
    expect(prevRes.status).toBe(201)
    const previewId = (prevRes.json.preview as { id: string }).id

    const runRes = await post(`/api/task-board/previews/${previewId}/run`, { input: { name: 'world' } })
    expect(runRes.status).toBe(200)
    expect((runRes.json.result as { stdout: string }).stdout.trim()).toBe('hi:--name|world')

    // Security: body executable/cwd overrides MUST be rejected with 400
    const overrideRes = await post(`/api/task-board/previews/${previewId}/run`, {
      executable: 'cmd.exe',
      input: { name: 'world' },
    })
    expect(overrideRes.status).toBe(400)
    expect(overrideRes.json.code).toBe('INVALID_INPUT')
    const cwdOverrideRes = await post(`/api/task-board/previews/${previewId}/run`, {
      cwd: projDir,
      input: { name: 'world' },
    })
    expect(cwdOverrideRes.status).toBe(400)
    expect(cwdOverrideRes.json.code).toBe('INVALID_INPUT')

    // Mode validation & stage check before merge
    const badPf = await post(`/api/task-board/tasks/${taskId}/preflight`, { mode: 'bogus' })
    expect(badPf.status).toBe(400)
    expect(badPf.json.code).toBe('INVALID_INPUT')
    const badFin = await post(`/api/task-board/tasks/${taskId}/finalize`, { mode: 'pr' })
    expect(badFin.status).toBe(400)
    expect(badFin.json.code).toBe('INVALID_INPUT')
    const earlyFin = await post(`/api/task-board/tasks/${taskId}/finalize`, { mode: 'local_merge' })
    expect(earlyFin.status).toBe(409)
    expect(earlyFin.json.code).toBe('INVALID_STAGE_TRANSITION')

    const stopRes = await post(`/api/task-board/previews/${previewId}/stop`, { reason: 'done' })
    expect(stopRes.status).toBe(200)
    expect((stopRes.json.preview as { status: string }).status).toBe('stopped')
  })
})
