import { readGitHeadSha } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import { decodeNodeRow, decodeTaskRow } from './store-decoders.js'
import {
  BoardDomainError,
  NODE_CONN_STATES,
  type HarnessNodeRecord,
  type NodeConnState,
  type NodeLoadState,
  type PoolSummary,
  type TaskRecord,
} from './types.js'

const DISPATCHABLE_CONN_STATES: ReadonlySet<NodeConnState> = new Set<NodeConnState>([
  'active_online',
  'standby_wakeable',
])

const HEARTBEAT_MONITORED_STATES: ReadonlySet<NodeConnState> = new Set<NodeConnState>([
  'active_online',
  'standby_wakeable',
])

export type NodeCheckResult =
  | { ok: true; node: HarnessNodeRecord; activeSlots: number }
  | {
      ok: false
      code: 'NODE_UNAVAILABLE' | 'CAPABILITY_MISSING' | 'NODE_CAPACITY_EXCEEDED'
      reason: string
      node: HarnessNodeRecord | null
      missingCapabilities?: string[]
      unverifiedCapabilities?: string[]
    }

export interface NodeProbeOutcome {
  connState: NodeConnState
  loadState?: NodeLoadState
  verifiedCapabilities?: string[]
  errorReason?: string | null
}

export interface HarnessPoolOptions {
  heartbeatTimeoutMs?: number
  sweepIntervalMs?: number
  now?: () => number
  manualProbe?: (node: HarnessNodeRecord) => Promise<NodeProbeOutcome>
  headShaResolver?: (projectRoot: string) => string | null
}

/**
 * Global Harness Resource Pool controller (Slice 2 §3 Step 0).
 *
 * Core invariants:
 * - Strict 5-state connection model (`active_online`, `standby_wakeable`, `offline_pending`,
 *   `error`, `unavailable`) orthogonal to `loadState` (`idle` | `busy`).
 * - User-configured `maxConcurrency` enforced per node.
 * - Offline / errored / missing-capability nodes STOP affected active tasks immediately;
 *   NO silent fallback or automatic rerouting is ever performed.
 */
export class HarnessPool {
  private readonly store: TaskBoardStore
  private readonly heartbeatTimeoutMs: number
  private readonly sweepIntervalMs: number
  private readonly nowFn: () => number
  private readonly manualProbe?: (node: HarnessNodeRecord) => Promise<NodeProbeOutcome>
  private readonly headShaResolver: (projectRoot: string) => string | null
  private sweepTimer: ReturnType<typeof setInterval> | null = null

  constructor(store: TaskBoardStore, options: HarnessPoolOptions = {}) {
    this.store = store
    this.heartbeatTimeoutMs = Math.max(1000, options.heartbeatTimeoutMs ?? 45_000)
    this.sweepIntervalMs = Math.max(1000, options.sweepIntervalMs ?? 15_000)
    this.nowFn = options.now ?? (() => Date.now())
    this.manualProbe = options.manualProbe
    this.headShaResolver = options.headShaResolver ?? readGitHeadSha
  }

  start(): void {
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => {
      try {
        this.sweepStaleHeartbeats()
      } catch {
        // Store closed during teardown
      }
    }, this.sweepIntervalMs)
    this.sweepTimer.unref?.()
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
  }

  getActiveSlotCount(nodeId: string, excludeTaskId?: string): number {
    return this.store.readControl((db) => {
      const row = excludeTaskId
        ? (db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM tasks
               WHERE claimed_by_node_id = ? AND stage IN ('developing', 'verifying')
                 AND stopped_reason IS NULL AND id != ?;`,
            )
            .get(nodeId, excludeTaskId) as Record<string, unknown> | undefined)
        : (db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM tasks
               WHERE claimed_by_node_id = ? AND stage IN ('developing', 'verifying')
                 AND stopped_reason IS NULL;`,
            )
            .get(nodeId) as Record<string, unknown> | undefined)
      return Number(row?.cnt ?? 0)
    })
  }

  recordHeartbeat(
    nodeId: string,
    patch: {
      connState?: NodeConnState
      loadState?: NodeLoadState
      errorReason?: string | null
      verifiedCapabilities?: string[]
      maxConcurrency?: number
    } = {},
  ): { node: HarnessNodeRecord; stoppedTaskIds: string[] } {
    const existing = this.store.getNode(nodeId)
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Harness node "${nodeId}" not found`, 404)
    }
    const nextConnState = patch.connState ?? existing.connState
    if (!NODE_CONN_STATES.includes(nextConnState)) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid connState "${String(nextConnState)}"`,
        400,
      )
    }
    const nextLoadState: NodeLoadState =
      nextConnState === 'active_online' || nextConnState === 'standby_wakeable'
        ? (patch.loadState ?? existing.loadState)
        : 'idle'

    const node = this.store.upsertNode({
      id: existing.id,
      displayName: existing.displayName,
      kind: existing.kind,
      connState: nextConnState,
      loadState: nextLoadState,
      declaredCapabilities: existing.declaredCapabilities,
      verifiedCapabilities: patch.verifiedCapabilities ?? existing.verifiedCapabilities,
      maxConcurrency: patch.maxConcurrency ?? existing.maxConcurrency,
      errorReason:
        nextConnState === 'error'
          ? (patch.errorReason ?? existing.errorReason ?? '节点接入异常')
          : nextConnState === 'unavailable'
            ? (patch.errorReason ?? '节点未安装或不可达')
            : null,
      lastHeartbeatAt: this.nowFn(),
    })

    const stoppedTaskIds: string[] = []
    if (!DISPATCHABLE_CONN_STATES.has(nextConnState)) {
      const reason =
        nextConnState === 'error'
          ? `节点 "${node.displayName}" 接入异常：${node.errorReason ?? '未提供原因'}`
          : nextConnState === 'unavailable'
            ? `节点 "${node.displayName}" 未安装或不可达`
            : `节点 "${node.displayName}" 已离线待接入`
      stoppedTaskIds.push(...this.stopActiveTasksOnNode(node.id, reason))
    }

    return { node, stoppedTaskIds }
  }

  /**
   * Transport-layer heartbeat timeout sweep (0 token).
   * Timed-out nodes fall back to `offline_pending` and immediately stop any active tasks
   * running on them — NEVER silently reassigning to another node.
   */
  sweepStaleHeartbeats(nowMs = this.nowFn()): {
    timedOutNodeIds: string[]
    stoppedTaskIds: string[]
  } {
    const timedOutNodeIds: string[] = []
    const stoppedTaskIds: string[] = []

    const staleNodes = this.store.readControl((db) => {
      const rows = db.prepare('SELECT * FROM harness_nodes;').all() as Record<string, unknown>[]
      return rows
        .map(decodeNodeRow)
        .filter(
          (n) =>
            HEARTBEAT_MONITORED_STATES.has(n.connState) &&
            n.lastHeartbeatAt !== null &&
            nowMs - n.lastHeartbeatAt > this.heartbeatTimeoutMs,
        )
    })

    for (const node of staleNodes) {
      this.store.writeControlTx((db, emit) => {
        db.prepare(
          `UPDATE harness_nodes
           SET conn_state = 'offline_pending', load_state = 'idle',
               error_reason = NULL, updated_at = ?
           WHERE id = ?;`,
        ).run(nowMs, node.id)
        const updatedRow = db
          .prepare('SELECT * FROM harness_nodes WHERE id = ?;')
          .get(node.id) as Record<string, unknown>
        const updated = decodeNodeRow(updatedRow)
        emit({
          type: 'node.heartbeat_timed_out',
          payload: {
            nodeId: node.id,
            previousConnState: node.connState,
            lastHeartbeatAt: node.lastHeartbeatAt,
            timeoutMs: this.heartbeatTimeoutMs,
          },
        })
        emit({ type: 'node.upserted', payload: { node: updated } })
      })
      timedOutNodeIds.push(node.id)
      const stopped = this.stopActiveTasksOnNode(
        node.id,
        `节点 "${node.displayName}" 心跳超时（>${Math.round(this.heartbeatTimeoutMs / 1000)}s）已跌回离线`,
      )
      stoppedTaskIds.push(...stopped)
    }

    return { timedOutNodeIds, stoppedTaskIds }
  }

  /**
   * Low-frequency manual probe helper after config edits or errors.
   * Never fakes remote login status for unstarted external apps.
   */
  async probeNode(nodeId: string): Promise<{ node: HarnessNodeRecord; probed: boolean; note: string }> {
    const existing = this.store.getNode(nodeId)
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Harness node "${nodeId}" not found`, 404)
    }
    if (!this.manualProbe) {
      return {
        node: existing,
        probed: false,
        note: '未注册主动探针：任务看板不会对未启动的外部 App 假装隔空登录测活，请等待传输层心跳或启动对应节点。',
      }
    }
    const outcome = await this.manualProbe(existing)
    const updated = this.recordHeartbeat(nodeId, {
      connState: outcome.connState,
      loadState: outcome.loadState,
      verifiedCapabilities: outcome.verifiedCapabilities,
      errorReason: outcome.errorReason,
    })
    return {
      node: updated.node,
      probed: true,
      note:
        outcome.connState === 'active_online' || outcome.connState === 'standby_wakeable'
          ? '实测探活成功'
          : `探活未就绪：${outcome.errorReason ?? outcome.connState}`,
    }
  }

  checkNodeDispatchable(
    nodeId: string,
    options: { requiredCapabilities?: string[]; excludeTaskId?: string } = {},
  ): NodeCheckResult {
    const node = this.store.getNode(nodeId)
    if (!node) {
      return {
        ok: false,
        code: 'NODE_UNAVAILABLE',
        reason: `目标节点 "${nodeId}" 不存在或未注册`,
        node: null,
      }
    }
    if (!DISPATCHABLE_CONN_STATES.has(node.connState)) {
      const stateLabel =
        node.connState === 'error'
          ? `接入异常（${node.errorReason ?? '未知错误'}）`
          : node.connState === 'unavailable'
            ? '未安装或不可达'
            : '离线待接入'
      return {
        ok: false,
        code: 'NODE_UNAVAILABLE',
        reason: `节点 "${node.displayName}" 当前状态为 ${stateLabel}`,
        node,
      }
    }

    const reqCaps = options.requiredCapabilities ?? []
    if (reqCaps.length > 0) {
      const verified = new Set(node.verifiedCapabilities)
      const declared = new Set(node.declaredCapabilities)
      const missing: string[] = []
      const unverified: string[] = []
      for (const cap of reqCaps) {
        if (!verified.has(cap)) {
          if (declared.has(cap)) unverified.push(cap)
          else missing.push(cap)
        }
      }
      if (missing.length > 0 || unverified.length > 0) {
        const parts: string[] = []
        if (missing.length > 0) parts.push(`缺失能力 [${missing.join(', ')}]`)
        if (unverified.length > 0) parts.push(`能力尚未实测已通 [${unverified.join(', ')}]`)
        return {
          ok: false,
          code: 'CAPABILITY_MISSING',
          reason: `节点 "${node.displayName}" ${parts.join('；')}`,
          node,
          missingCapabilities: missing,
          unverifiedCapabilities: unverified,
        }
      }
    }

    const activeSlots = this.getActiveSlotCount(node.id, options.excludeTaskId)
    if (activeSlots >= node.maxConcurrency) {
      return {
        ok: false,
        code: 'NODE_CAPACITY_EXCEEDED',
        reason: `节点 "${node.displayName}" 已达自定义并发上限 (${activeSlots}/${node.maxConcurrency})`,
        node,
      }
    }

    return { ok: true, node, activeSlots }
  }

  /**
   * Strict dispatch/claim entrypoint:
   * - If target node is offline/errored/missing required capability, immediately marks the task
   *   `stopped_offline` and throws `TASK_STOPPED_OFFLINE` (ZERO silent fallback).
   * - If node is online but at capacity, throws `NODE_CAPACITY_EXCEEDED` without mutating or rerouting.
   */
  dispatchOrClaimTask(input: {
    taskId: string
    nodeId: string
    expectedSpecVersion: number
    requiredCapabilities?: string[]
  }): TaskRecord {
    const task = this.store.getTask(input.taskId)
    if (!task) {
      throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    }
    const check = this.checkNodeDispatchable(input.nodeId, {
      requiredCapabilities: input.requiredCapabilities,
      excludeTaskId: task.id,
    })
    if (!check.ok) {
      if (check.code === 'NODE_CAPACITY_EXCEEDED') {
        throw new BoardDomainError('NODE_CAPACITY_EXCEEDED', check.reason, 409, {
          taskId: task.id,
          nodeId: input.nodeId,
        })
      }
      const stopReason = `停线于阶段 ${task.stage}：${check.reason}（禁止静默降级替代，请等待恢复或手动改派）`
      this.stopTaskWithHeadSha(task, input.nodeId, stopReason)
      throw new BoardDomainError('TASK_STOPPED_OFFLINE', stopReason, 409, {
        taskId: task.id,
        nodeId: input.nodeId,
        stage: task.stage,
        reasonCode: check.code,
        missingCapabilities: check.missingCapabilities,
        unverifiedCapabilities: check.unverifiedCapabilities,
      })
    }

    const claimed = this.store.claimTask({
      taskId: task.id,
      nodeId: input.nodeId,
      expectedSpecVersion: input.expectedSpecVersion,
    })
    return claimed
  }

  /**
   * Manual reassignment after offline stop-line. Strictly validates the target node is
   * online, has spare capacity, and (when `forbidNodeIds` contains implementer node) is distinct.
   */
  reassignTask(input: {
    taskId: string
    newNodeId: string
    requiredCapabilities?: string[]
    forbidNodeIds?: string[]
  }): { task: TaskRecord; needsReadOnlyReprobe: boolean; currentHeadSha: string | null } {
    const task = this.store.getTask(input.taskId)
    if (!task) {
      throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    }
    if (input.forbidNodeIds?.includes(input.newNodeId)) {
      throw new BoardDomainError(
        'SAME_SESSION_REVIEW_FORBIDDEN',
        `Cannot reassign review step to implementer node "${input.newNodeId}"`,
        409,
        { taskId: task.id, nodeId: input.newNodeId },
      )
    }
    const check = this.checkNodeDispatchable(input.newNodeId, {
      requiredCapabilities: input.requiredCapabilities,
      excludeTaskId: task.id,
    })
    if (!check.ok) {
      throw new BoardDomainError(check.code, check.reason, 409, {
        taskId: task.id,
        newNodeId: input.newNodeId,
      })
    }

    const resumeInfo = this.prepareResume(task.id)
    const updated = this.store.reassignStoppedTask(task.id, input.newNodeId)
    return {
      task: updated,
      needsReadOnlyReprobe: resumeInfo.needsReadOnlyReprobe,
      currentHeadSha: resumeInfo.currentHeadSha,
    }
  }

  /**
   * Before resuming a stopped task, checks if project Git HEAD moved since stop-line
   * ("恢复前若代码 HEAD 已前进，先自动重跑一次轻量只读摸底").
   */
  prepareResume(taskId: string): {
    stoppedHeadSha: string | null
    currentHeadSha: string | null
    needsReadOnlyReprobe: boolean
  } {
    const task = this.store.getTask(taskId)
    if (!task) {
      throw new BoardDomainError('NOT_FOUND', `Task "${taskId}" not found`, 404)
    }
    const project = this.store.getProject(task.projectId)
    const currentHeadSha =
      project && project.isGitRepo ? this.safeResolveHeadSha(project.rootPath) : null
    const needsReadOnlyReprobe =
      task.stoppedHeadSha !== null &&
      currentHeadSha !== null &&
      task.stoppedHeadSha !== currentHeadSha
    return {
      stoppedHeadSha: task.stoppedHeadSha,
      currentHeadSha,
      needsReadOnlyReprobe,
    }
  }

  getPoolSummary(requiredCapabilities: readonly string[] = []): PoolSummary {
    const nodes = this.store.listNodes()
    let activeCount = 0
    let standbyCount = 0
    let offlineCount = 0
    let errorCount = 0
    let unavailableCount = 0
    const covered = new Set<string>()

    for (const node of nodes) {
      if (node.connState === 'active_online') activeCount += 1
      else if (node.connState === 'standby_wakeable') standbyCount += 1
      else if (node.connState === 'offline_pending') offlineCount += 1
      else if (node.connState === 'error') errorCount += 1
      else unavailableCount += 1

      if (DISPATCHABLE_CONN_STATES.has(node.connState)) {
        for (const cap of node.verifiedCapabilities) covered.add(cap)
      }
    }
    const missingCapabilities = requiredCapabilities.filter((c) => !covered.has(c))
    return {
      total: nodes.length,
      readyCount: activeCount + standbyCount,
      activeCount,
      standbyCount,
      offlineCount,
      errorCount,
      unavailableCount,
      missingCapabilities,
    }
  }

  private stopActiveTasksOnNode(nodeId: string, reason: string): string[] {
    const activeTasks = this.store.readControl((db) => {
      const rows = db
        .prepare(
          `SELECT * FROM tasks
           WHERE claimed_by_node_id = ? AND stage IN ('developing', 'verifying')
             AND stopped_reason IS NULL;`,
        )
        .all(nodeId) as Record<string, unknown>[]
      return rows.map(decodeTaskRow)
    })
    const stoppedIds: string[] = []
    for (const task of activeTasks) {
      this.stopTaskWithHeadSha(task, nodeId, reason)
      stoppedIds.push(task.id)
    }
    return stoppedIds
  }

  private stopTaskWithHeadSha(task: TaskRecord, nodeId: string, reason: string): void {
    const project = this.store.getProject(task.projectId)
    const headSha =
      project && project.isGitRepo ? this.safeResolveHeadSha(project.rootPath) : null
    this.store.markStoppedOffline(task.id, nodeId, reason)
    if (headSha) {
      this.store.writeControlTx((db) => {
        db.prepare('UPDATE tasks SET stopped_head_sha = ? WHERE id = ?;').run(headSha, task.id)
      })
    }
  }

  private safeResolveHeadSha(rootPath: string): string | null {
    try {
      return this.headShaResolver(rootPath)
    } catch {
      return null
    }
  }
}
