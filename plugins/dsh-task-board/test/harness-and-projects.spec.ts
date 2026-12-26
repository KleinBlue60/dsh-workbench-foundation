import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BoardDomainError,
  CURRENT_SCHEMA_VERSION,
  HarnessPool,
  TaskBoardStore,
  bindProjectDirectory,
  captureDirectorySnapshot,
  createSubstep,
  diffDirectorySnapshots,
  markSubstepIntegrated,
  probeProjectDirectory,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'test@local.invalid'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true })
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true }).trim()
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('HarnessPool 5-state heartbeat, concurrency caps & strict stop-line', () => {
  it('enforces offline/error/capability stop-line with ZERO silent fallback even when healthy peer exists', () => {
    let now = 1_000_000
    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    const pool = new HarnessPool(store, { heartbeatTimeoutMs: 10_000, now: () => now })

    store.upsertNode({
      id: 'node-healthy',
      displayName: '健康节点',
      kind: 'dsh_local',
      connState: 'active_online',
      verifiedCapabilities: ['code_edit', 'image_gen'],
      maxConcurrency: 2,
      lastHeartbeatAt: now,
    })
    store.upsertNode({
      id: 'node-target',
      displayName: '目标离线节点',
      kind: 'external_agent',
      connState: 'offline_pending',
      declaredCapabilities: ['code_edit', 'image_gen'],
      verifiedCapabilities: ['code_edit'],
      maxConcurrency: 1,
      lastHeartbeatAt: now,
    })
    store.upsertNode({
      id: 'node-err',
      displayName: '报错节点',
      kind: 'external_agent',
      connState: 'error',
      errorReason: 'HTTP 401 未登录',
      maxConcurrency: 1,
    })
    store.upsertNode({
      id: 'node-standby',
      displayName: '待命节点',
      kind: 'external_agent',
      connState: 'standby_wakeable',
      verifiedCapabilities: ['review'],
      maxConcurrency: 1,
      lastHeartbeatAt: now,
    })
    store.upsertNode({
      id: 'node-missing',
      displayName: '未安装节点',
      kind: 'external_agent',
      connState: 'unavailable',
      maxConcurrency: 1,
    })

    const summary = pool.getPoolSummary(['code_edit', 'image_gen', 'video'])
    expect(summary).toEqual({
      total: 5,
      readyCount: 2,
      activeCount: 1,
      standbyCount: 1,
      offlineCount: 1,
      errorCount: 1,
      unavailableCount: 1,
      missingCapabilities: ['video'],
    })

    const proj = store.createProject({ name: 'p', rootPath: '/repo/p' })
    const task = store.createTask({ projectId: proj.id, title: 'Need offline node' })
    store.lockSpec({ taskId: task.id, specText: 'v1 spec', autoQueue: true })

    // Dispatch to offline node -> must stop-line immediately, NEVER fall back to node-healthy
    expect(() =>
      pool.dispatchOrClaimTask({
        taskId: task.id,
        nodeId: 'node-target',
        expectedSpecVersion: 1,
      }),
    ).toThrowError(BoardDomainError)
    const stopped = store.getTask(task.id)!
    expect(stopped.stoppedReason).toContain('离线待接入')
    expect(stopped.stoppedNodeId).toBe('node-target')
    expect(stopped.claimedByNodeId).toBeNull()

    // Manual reassign to node with declared-but-unverified capability fails
    expect(() =>
      pool.reassignTask({
        taskId: task.id,
        newNodeId: 'node-healthy',
        requiredCapabilities: ['unverified_cap'],
      }),
    ).toThrowError(/缺失能力/)

    // Manual reassign to healthy node succeeds & clears stop-line
    const reassigned = pool.reassignTask({
      taskId: task.id,
      newNodeId: 'node-healthy',
      requiredCapabilities: ['code_edit'],
    })
    expect(reassigned.task.stoppedReason).toBeNull()
    expect(reassigned.task.assignedNodeId).toBe('node-healthy')

    // Bring node-target online but only `declared` image_gen -> dispatch stops on unverified cap
    pool.recordHeartbeat('node-target', { connState: 'active_online' })
    expect(() =>
      pool.dispatchOrClaimTask({
        taskId: task.id,
        nodeId: 'node-target',
        expectedSpecVersion: 1,
        requiredCapabilities: ['image_gen'],
      }),
    ).toThrowError(/尚未实测已通/)
    expect(store.getTask(task.id)?.stoppedReason).toContain('尚未实测已通')

    store.close()
  })

  it('enforces custom maxConcurrency, heartbeat timeout sweep, and HEAD-change reprobe detection', async () => {
    let now = 2_000_000
    const repoDir = makeTempDir('tb-head-repo-')
    const head1 = initGitRepo(repoDir)

    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    const pool = new HarnessPool(store, { heartbeatTimeoutMs: 5_000, now: () => now })

    store.upsertNode({
      id: 'cap-1',
      displayName: '单并发节点',
      kind: 'dsh_local',
      connState: 'active_online',
      verifiedCapabilities: ['code_edit'],
      maxConcurrency: 1,
      lastHeartbeatAt: now,
    })
    store.upsertNode({
      id: 'cap-2',
      displayName: '备用在线节点',
      kind: 'external_agent',
      connState: 'active_online',
      verifiedCapabilities: ['code_edit'],
      maxConcurrency: 2,
      lastHeartbeatAt: now,
    })

    const { project } = bindProjectDirectory(store, { name: 'HeadTest', rootPath: repoDir })
    const t1 = store.createTask({ projectId: project.id, title: 'T1' })
    const t2 = store.createTask({ projectId: project.id, title: 'T2' })
    store.lockSpec({ taskId: t1.id, specText: 's1', autoQueue: true })
    store.lockSpec({ taskId: t2.id, specText: 's2', autoQueue: true })

    pool.dispatchOrClaimTask({ taskId: t1.id, nodeId: 'cap-1', expectedSpecVersion: 1 })
    expect(pool.getActiveSlotCount('cap-1')).toBe(1)

    // Exceeds custom maxConcurrency=1 -> blocked without rerouting to cap-2
    expect(() =>
      pool.dispatchOrClaimTask({ taskId: t2.id, nodeId: 'cap-1', expectedSpecVersion: 1 }),
    ).toThrowError(/并发上限/)
    expect(store.getTask(t2.id)?.claimedByNodeId).toBeNull()

    // Heartbeat timeout sweep marks cap-1 offline and stops t1, recording head1
    now += 6_000
    // Keep cap-2 alive
    pool.recordHeartbeat('cap-2', { connState: 'active_online' })
    const swept = pool.sweepStaleHeartbeats(now)
    expect(swept.timedOutNodeIds).toEqual(['cap-1'])
    expect(swept.stoppedTaskIds).toEqual([t1.id])
    expect(store.getNode('cap-1')?.connState).toBe('offline_pending')
    expect(store.getTask(t1.id)?.stoppedHeadSha).toBe(head1)

    // Advance HEAD while stopped -> reassign signals needsReadOnlyReprobe: true
    writeFileSync(join(repoDir, 'new.txt'), 'moved\n', 'utf8')
    execFileSync('git', ['add', 'new.txt'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'advance'], { cwd: repoDir, windowsHide: true })
    const resumed = pool.reassignTask({ taskId: t1.id, newNodeId: 'cap-2', forbidNodeIds: ['cap-1'] })
    expect(resumed.needsReadOnlyReprobe).toBe(true)
    expect(resumed.currentHeadSha).not.toBe(head1)

    // Forbid reassigning review step to implementer node
    store.markStoppedOffline(t1.id, 'cap-2', 'offline again')
    expect(() =>
      pool.reassignTask({ taskId: t1.id, newNodeId: 'cap-2', forbidNodeIds: ['cap-2'] }),
    ).toThrowError(/cannot reassign review step/i)

    // Manual probe without registered probe never fakes online status
    const probeRes = await pool.probeNode('cap-1')
    expect(probeRes.probed).toBe(false)
    expect(probeRes.node.connState).toBe('offline_pending')

    store.close()
  })
})

describe('Project directory binding, non-Git parallel write ban & substep staleness', () => {
  it('binds Git repo with dirty count banner and Chinese filename detection, and forbids parallel write_code on non-Git folder', () => {
    const gitDir = makeTempDir('tb-git-')
    initGitRepo(gitDir)
    writeFileSync(join(gitDir, '中文笔记.md'), 'dirty\n', 'utf8')

    const nonGitDir = makeTempDir('tb-nongit-')
    writeFileSync(join(nonGitDir, 'notes.txt'), 'alpha\n', 'utf8')

    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const gitBound = bindProjectDirectory(store, { name: 'Git项目', rootPath: gitDir })
    expect(gitBound.probe.isGitRepo).toBe(true)
    expect(gitBound.probe.defaultBranch).toBe('main')
    expect(gitBound.probe.dirtyCount).toBe(1)
    expect(gitBound.probe.isolationBanner).toContain('1 个未提交改动')
    expect(gitBound.probe.parallelWriteAllowed).toBe(true)

    const nonGitProbe = probeProjectDirectory(nonGitDir)
    expect(nonGitProbe.isGitRepo).toBe(false)
    expect(nonGitProbe.parallelWriteAllowed).toBe(false)
    expect(nonGitProbe.isolationBanner).toContain('禁用并行写码')

    const nonGitBound = bindProjectDirectory(store, { name: '普通目录', rootPath: nonGitDir })
    const nonGitTask = store.createTask({ projectId: nonGitBound.project.id, title: 'Serial only' })
    store.lockSpec({ taskId: nonGitTask.id, specText: 'v1 spec' })

    // Parallel write_code MUST be hard-blocked on non-Git directory
    expect(() =>
      createSubstep(store, {
        taskId: nonGitTask.id,
        title: 'Parallel edit attempt',
        mode: 'parallel',
        kind: 'write_code',
        allowedPaths: ['notes.txt'],
      }),
    ).toThrowError(/not a Git repository/i)

    // Serial write_code is allowed on non-Git directory
    const serial = createSubstep(store, {
      taskId: nonGitTask.id,
      title: 'Serial edit',
      mode: 'serial',
      kind: 'write_code',
    })
    expect(serial.mode).toBe('serial')

    // Non-Git file-level snapshot diff detects added / modified / deleted
    const snap1 = captureDirectorySnapshot(nonGitDir)
    writeFileSync(join(nonGitDir, 'notes.txt'), 'beta\n', 'utf8')
    writeFileSync(join(nonGitDir, 'added.txt'), 'new\n', 'utf8')
    const snap2 = captureDirectorySnapshot(nonGitDir)
    expect(diffDirectorySnapshots(snap1, snap2)).toEqual({
      added: ['added.txt'],
      modified: ['notes.txt'],
      deleted: [],
    })
    rmSync(join(nonGitDir, 'notes.txt'))
    const snap3 = captureDirectorySnapshot(nonGitDir)
    expect(diffDirectorySnapshots(snap2, snap3).deleted).toEqual(['notes.txt'])

    // On Git repo: parallel write_code requires disjoint allowedPaths & marks siblings stale on integrate
    const gitTask = store.createTask({ projectId: gitBound.project.id, title: 'Parallel ok' })
    store.lockSpec({ taskId: gitTask.id, specText: 'v1 git spec' })
    const subA = createSubstep(store, {
      taskId: gitTask.id,
      title: 'Slice A',
      mode: 'parallel',
      kind: 'write_code',
      allowedPaths: ['src/a'],
    })
    expect(() =>
      createSubstep(store, {
        taskId: gitTask.id,
        title: 'Slice A overlap',
        mode: 'parallel',
        kind: 'write_code',
        allowedPaths: ['src/a/sub.ts'],
      }),
    ).toThrowError(/overlap/i)

    const subB = createSubstep(store, {
      taskId: gitTask.id,
      title: 'Slice B',
      mode: 'parallel',
      kind: 'write_code',
      allowedPaths: ['src/b'],
    })
    store.writeControlTx((db) => {
      db.prepare("UPDATE task_substeps SET status = 'passed' WHERE id = ?;").run(subB.id)
    })

    const integrated = markSubstepIntegrated(store, subA.id, 'abc123')
    expect(integrated.integrated.status).toBe('integrated')
    expect(integrated.staledSubstepIds).toEqual([subB.id])

    store.close()
  })

  it('upgrades an existing v1 SQLite database idempotently to latest schema without losing data', () => {
    const dir = makeTempDir('tb-mig-')
    const dbPath = join(dir, 'board.sqlite')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 100);
      CREATE TABLE harness_nodes (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, kind TEXT NOT NULL, conn_state TEXT NOT NULL, load_state TEXT NOT NULL DEFAULT 'idle', declared_capabilities_json TEXT NOT NULL DEFAULT '[]', verified_capabilities_json TEXT NOT NULL DEFAULT '[]', max_concurrency INTEGER NOT NULL DEFAULT 1, error_reason TEXT, last_heartbeat_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE, is_git_repo INTEGER NOT NULL DEFAULT 1, default_branch TEXT, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO projects VALUES ('p1', 'Legacy', '/legacy', 1, 'main', 'active', 100, 100);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT 'confirm', spec_version INTEGER NOT NULL DEFAULT 0, locked_spec_text TEXT, locked_spec_hash TEXT, paused INTEGER NOT NULL DEFAULT 0, paused_at INTEGER, stopped_reason TEXT, stopped_node_id TEXT, claimed_by_node_id TEXT, assigned_node_id TEXT, reviewer_node_id TEXT, device_test_target TEXT NOT NULL DEFAULT 'both', must_preserve_item_ids_json TEXT NOT NULL DEFAULT '[]', acceptance_items_json TEXT NOT NULL DEFAULT '[]', rework_count INTEGER NOT NULL DEFAULT 0, same_root_cause_streak INTEGER NOT NULL DEFAULT 0, last_failure_fingerprint TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE task_messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, spec_version INTEGER NOT NULL, sender_kind TEXT NOT NULL, sender_id TEXT NOT NULL, sender_session_id TEXT, target_recipients_json TEXT NOT NULL DEFAULT '[]', reply_to_message_id TEXT, content TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL);
      CREATE TABLE task_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, spec_version INTEGER NOT NULL, role TEXT NOT NULL, node_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, artifact_hash TEXT, created_at INTEGER NOT NULL, finished_at INTEGER);
      CREATE TABLE preview_registrations (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, cap_token_hash TEXT NOT NULL, port INTEGER, pid INTEGER, process_started_at INTEGER, round INTEGER NOT NULL DEFAULT 1, artifact_hash TEXT, status TEXT NOT NULL DEFAULT 'active', last_accessed_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE memory_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, spec_version INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, sent_at INTEGER);
      CREATE TABLE board_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, project_id TEXT, task_id TEXT, spec_version INTEGER, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
    `)
    raw.close()

    const store = new TaskBoardStore({ dbPath })
    try {
      expect(CURRENT_SCHEMA_VERSION).toBe(5)
      expect(store.getProject('p1')?.name).toBe('Legacy')
      const t = store.createTask({ projectId: 'p1', title: 'After upgrade' })
      expect(t.fingerprintHistory).toEqual([])
      expect(t.circuitBreakerReason).toBeNull()
      expect(t.stoppedHeadSha).toBeNull()
    } finally {
      store.close()
    }
  })
})
