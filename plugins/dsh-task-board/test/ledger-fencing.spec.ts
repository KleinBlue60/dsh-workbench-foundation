import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BoardDomainError,
  TaskBoardStore,
  detectPauseIntent,
  normalizeTextHash,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-task-board-test-'))
  tempDirs.push(dir)
  return join(dir, 'board.sqlite')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TaskBoardStore SQLite WAL persistence & core contracts', () => {
  it('persists WAL database across reopen with strictly monotonic eventId', () => {
    const dbPath = makeTempDbPath()
    const store1 = new TaskBoardStore({ dbPath })
    expect(store1.journalMode).toBe('wal')

    const node = store1.upsertNode({
      id: 'dsh-local',
      displayName: '本机 DSH',
      kind: 'dsh_local',
      connState: 'active_online',
      declaredCapabilities: ['code_edit', 'planning'],
      verifiedCapabilities: ['code_edit'],
      maxConcurrency: 3,
    })
    expect(node.maxConcurrency).toBe(3)

    const proj = store1.createProject({
      name: '记忆项目',
      rootPath: 'D:\\项目文件\\antigravity\\记忆',
      isGitRepo: true,
      defaultBranch: 'main',
    })
    const task = store1.createTask({
      projectId: proj.id,
      title: '首轮记忆检索接入',
      summary: '验证热账本落盘与重启恢复',
    })
    const msg = store1.appendMessage({
      taskId: task.id,
      senderKind: 'human',
      senderId: 'owner',
      content: '先把需求摘要落盘验证',
    })
    const latest1 = store1.getLatestEventId()
    expect(latest1).toBeGreaterThanOrEqual(4)
    store1.close()

    const store2 = new TaskBoardStore({ dbPath })
    expect(store2.journalMode).toBe('wal')
    expect(store2.getNode('dsh-local')?.verifiedCapabilities).toEqual(['code_edit'])
    expect(store2.getProject(proj.id)?.name).toBe('记忆项目')
    expect(store2.getTask(task.id)?.title).toBe('首轮记忆检索接入')
    expect(store2.listMessages(task.id).map((m) => m.id)).toEqual([msg.id])

    const events = store2.listEventsAfter(0)
    expect(events.length).toBe(latest1)
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.eventId).toBeGreaterThan(events[i - 1]!.eventId)
    }
    store2.close()
  })

  it('enforces specVersion fencing, normalized CRLF hashing, and rejects stale runs without mutating task', () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const proj = store.createProject({ name: 'demo', rootPath: '/repo/demo' })
    const task = store.createTask({ projectId: proj.id, title: 'Fence test' })
    expect(task.specVersion).toBe(0)

    // Cannot enter queued before locking spec
    expect(() =>
      store.transitionStage({ taskId: task.id, toStage: 'queued' }),
    ).toThrowError(BoardDomainError)

    // CRLF vs LF produces identical spec hash
    expect(normalizeTextHash('line1\r\nline2')).toBe(normalizeTextHash('line1\nline2'))

    const { task: v1Task, outbox } = store.lockSpec({
      taskId: task.id,
      specText: '目标：实现安全隔离\r\n验收：单测全绿',
      autoQueue: true,
    })
    expect(v1Task.specVersion).toBe(1)
    expect(v1Task.stage).toBe('queued')
    expect(outbox.kind).toBe('locked_spec')
    expect(outbox.specVersion).toBe(1)
    expect(store.listPendingOutbox().length).toBe(1)

    const claimed = store.claimTask({
      taskId: task.id,
      nodeId: 'dsh-local',
      expectedSpecVersion: 1,
    })
    expect(claimed.stage).toBe('developing')

    const v1Run = store.registerRun({
      taskId: task.id,
      specVersion: 1,
      role: 'implement',
      nodeId: 'dsh-local',
      sessionId: 'sess-impl-1',
    })

    // User confirms mid-flight spec change -> bump to v2
    const bumped = store.bumpSpecVersion({
      taskId: task.id,
      reason: '新增移动端暗黑模式适配要求',
      returnToConfirm: true,
    })
    expect(bumped.task.specVersion).toBe(2)
    expect(bumped.task.stage).toBe('confirm')
    expect(bumped.fencedRunIds).toEqual([v1Run.id])

    // Stale transition attempt at v1 must fail atomically with zero phantom events
    const eventCountBefore = store.getLatestEventId()
    expect(() =>
      store.transitionStage({
        taskId: task.id,
        toStage: 'queued',
        expectedSpecVersion: 1,
      }),
    ).toThrowError(/Stale specVersion/i)
    expect(store.getLatestEventId()).toBe(eventCountBefore)

    // Stale run completion at v1 must be rejected and recorded as audit event without changing task
    const staleResult = store.completeRun({
      runId: v1Run.id,
      submittedSpecVersion: 1,
      outcome: 'accepted',
      summary: 'Old v1 output',
    })
    expect(staleResult.accepted).toBe(false)
    if (!staleResult.accepted) {
      expect(staleResult.code).toBe('STALE_SPEC_VERSION')
      expect(staleResult.currentSpecVersion).toBe(2)
      expect(staleResult.run.status).toBe('rejected_stale_spec')
    }
    expect(store.getTask(task.id)?.stage).toBe('confirm')
    const latestEvents = store.listEventsAfter(eventCountBefore)
    expect(latestEvents.some((e) => e.type === 'task.run_rejected_stale_spec')).toBe(true)

    store.close()
  })

  it('enforces §5.4 Rule 2 pause boundary, negation intent filter, and offline stop-line separation', () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const proj = store.createProject({ name: 'p', rootPath: '/repo/p' })
    const task = store.createTask({ projectId: proj.id, title: 'Pause boundary' })

    // confirm -> pause forbidden
    expect(() => store.pauseTask(task.id)).toThrowError(/Cannot pause task/)

    // queued -> pause forbidden
    store.lockSpec({ taskId: task.id, specText: 'spec v1', autoQueue: true })
    expect(() => store.pauseTask(task.id)).toThrowError(/Cannot pause task/)

    // claimed developing -> pause allowed, resume restores developing
    store.claimTask({ taskId: task.id, nodeId: 'node-1', expectedSpecVersion: 1 })
    const paused = store.pauseTask(task.id, '用户手动暂停')
    expect(paused.paused).toBe(true)
    expect(paused.stage).toBe('developing')
    expect(paused.stoppedReason).toBeNull()

    const resumed = store.resumeTask(task.id)
    expect(resumed.paused).toBe(false)
    expect(resumed.stage).toBe('developing')

    // Offline stop-line is strictly orthogonal to `paused` and blocks stage advance
    const stopped = store.markStoppedOffline(task.id, 'node-1', '节点断连 401')
    expect(stopped.stoppedReason).toBe('节点断连 401')
    expect(stopped.stoppedNodeId).toBe('node-1')
    expect(stopped.paused).toBe(false)
    expect(() =>
      store.transitionStage({ taskId: task.id, toStage: 'verifying', expectedSpecVersion: 1 }),
    ).toThrowError(/offline/i)

    // Manual reassign clears stop-line
    const reassigned = store.reassignStoppedTask(task.id, 'node-2')
    expect(reassigned.stoppedReason).toBeNull()
    expect(reassigned.assignedNodeId).toBe('node-2')

    // verifying -> testing: pause allowed in verifying, forbidden in testing
    store.transitionStage({ taskId: task.id, toStage: 'verifying', expectedSpecVersion: 1 })
    store.pauseTask(task.id)
    store.resumeTask(task.id)
    store.transitionStage({ taskId: task.id, toStage: 'testing', expectedSpecVersion: 1 })
    expect(() => store.pauseTask(task.id)).toThrowError(/Cannot pause task/)

    // §5.4 Rule 2 chat intent helper rejects negations
    expect(detectPauseIntent('暂停一下')).toBe(true)
    expect(detectPauseIntent('pause')).toBe(true)
    expect(detectPauseIntent('先别暂停，继续做完')).toBe(false)
    expect(detectPauseIntent('不要暂停任务')).toBe(false)
    expect(detectPauseIntent("don't pause yet")).toBe(false)

    store.close()
  })

  it('enforces §5.4 Rule 4 project removal orphan prevention & Gate 2 distinct review session', () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const proj = store.createProject({ name: 'orphan-check', rootPath: '/repo/orphan' })
    const task = store.createTask({ projectId: proj.id, title: 'Active work' })

    // Cannot remove project while active task exists without explicit cascadeAction
    expect(() => store.removeProject(proj.id)).toThrowError(/still has 1 active task/i)

    // Distinct review session invariant
    store.lockSpec({ taskId: task.id, specText: 'v1', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'n1', expectedSpecVersion: 1 })
    expect(() =>
      store.registerRun({
        taskId: task.id,
        specVersion: 1,
        role: 'review',
        nodeId: 'n2',
        sessionId: 'sess-same',
        implementerSessionId: 'sess-same',
      }),
    ).toThrowError(/cannot share implementer session/i)

    const validReview = store.registerRun({
      taskId: task.id,
      specVersion: 1,
      role: 'review',
      nodeId: 'n2',
      sessionId: 'sess-fresh-blind',
      implementerSessionId: 'sess-same',
    })
    expect(validReview.role).toBe('review')

    // Explicit cascadeAction cancels active tasks and archives project (zero orphans)
    const removed = store.removeProject(proj.id, { cascadeAction: 'cancel_active' })
    expect(removed.project.status).toBe('archived')
    expect(removed.cancelledTaskIds).toEqual([task.id])
    expect(store.getTask(task.id)?.stage).toBe('cancelled')
    expect(store.listRuns(task.id).every((r) => r.status !== 'running')).toBe(true)

    // Returning a stopped task to confirm clears stoppedReason so future claim succeeds
    const p2 = store.createProject({ name: 'reset-check', rootPath: '/repo/reset' })
    const t2 = store.createTask({ projectId: p2.id, title: 'Stop reset' })
    store.lockSpec({ taskId: t2.id, specText: 'v1', autoQueue: true })
    store.claimTask({ taskId: t2.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.markStoppedOffline(t2.id, 'n1', 'offline boom')
    const bumped = store.bumpSpecVersion({ taskId: t2.id, reason: 'retry fresh', returnToConfirm: true })
    expect(bumped.task.stoppedReason).toBeNull()
    expect(bumped.task.stoppedNodeId).toBeNull()
    store.lockSpec({ taskId: t2.id, specText: 'v2', autoQueue: true })
    expect(store.claimTask({ taskId: t2.id, nodeId: 'n2', expectedSpecVersion: bumped.task.specVersion + 1 }).stage).toBe('developing')

    store.close()
  })
})
