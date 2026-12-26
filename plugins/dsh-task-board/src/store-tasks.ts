import { randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  assertCanPause,
  assertCanResume,
  assertLegalStageTransition,
  assertSpecVersionFence,
  assertSubstepsJoinBarrier,
  isTaskActive,
  normalizeTextHash,
} from './state-machine.js'
import { enqueueOutboxRow } from './store-aux.js'
import { supersedeApprovalsTx } from './store-approvals.js'
import {
  assertNonEmptyString,
  decodeSubstepRow,
  type StoreEmitFn,
} from './store-decoders.js'
import {
  BoardDomainError,
  type CreateTaskInput,
  type MemoryOutboxRecord,
  type ProjectRecord,
  type TaskAcceptanceItem,
  type TaskRecord,
  type TaskStage,
} from './types.js'

export interface StoreTaskDeps {
  db: DatabaseSync
  stmt: (sql: string) => StatementSync
  nowFn: () => number
  requireProject: (id: string) => ProjectRecord
  requireTask: (id: string) => TaskRecord
  touchProject: (projectId: string, ts: number) => void
}

export function createTaskTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  input: CreateTaskInput,
): TaskRecord {
  const projectId = assertNonEmptyString(input.projectId, 'task.projectId')
  const title = assertNonEmptyString(input.title, 'task.title')
  const id = input.id?.trim() || `task_${randomUUID().slice(0, 8)}`
  const project = deps.requireProject(projectId)
  if (project.status !== 'active') {
    throw new BoardDomainError('CONFLICT', `Project "${projectId}" is archived`, 409)
  }
  const ts = deps.nowFn()
  deps
    .stmt(
      `INSERT INTO tasks (
        id, project_id, title, summary, stage, spec_version,
        assigned_node_id, reviewer_node_id, device_test_target,
        acceptance_items_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'confirm', 0, ?, ?, ?, ?, ?, ?);`,
    )
    .run(
      id,
      projectId,
      title,
      (input.summary ?? '').trim(),
      input.assignedNodeId ?? null,
      input.reviewerNodeId ?? null,
      input.deviceTestTarget ?? 'both',
      JSON.stringify(input.acceptanceItems ?? []),
      ts,
      ts,
    )
  deps.touchProject(projectId, ts)
  const created = deps.requireTask(id)
  emit({
    type: 'task.created',
    projectId,
    taskId: created.id,
    specVersion: created.specVersion,
    payload: { task: created },
  })
  return created
}

export function lockSpecTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  input: {
    taskId: string
    specText: string
    acceptanceItems?: TaskAcceptanceItem[]
    autoQueue?: boolean
    expectedSpecVersion?: number
  },
): { task: TaskRecord; outbox: MemoryOutboxRecord } {
  const specText = assertNonEmptyString(input.specText, 'specText')
  const task = deps.requireTask(input.taskId)
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError('CONFLICT', `Cannot lock spec on terminal task "${task.id}"`, 409)
  }
  if (input.expectedSpecVersion !== undefined) {
    assertSpecVersionFence(task, input.expectedSpecVersion)
  }
  const nextVersion = Math.max(1, task.specVersion + 1)
  const specHash = normalizeTextHash(specText)
  const nextStage: TaskStage =
    input.autoQueue && task.stage === 'confirm' ? 'queued' : task.stage
  const nextItems = input.acceptanceItems ?? task.acceptanceItems
  const ts = deps.nowFn()

  deps
    .stmt(
      `UPDATE task_runs
       SET status = 'rejected_stale_spec', finished_at = ?
       WHERE task_id = ? AND spec_version < ? AND status = 'running';`,
    )
    .run(ts, task.id, nextVersion)

  supersedeApprovalsTx(deps.db, { taskId: task.id, reason: 'task_spec_locked', nowMs: ts })

  deps
    .stmt(
      `UPDATE tasks
       SET spec_version = ?, locked_spec_text = ?, locked_spec_hash = ?,
           stage = ?, acceptance_items_json = ?, updated_at = ?
       WHERE id = ?;`,
    )
    .run(nextVersion, specText, specHash, nextStage, JSON.stringify(nextItems), ts, task.id)
  deps.touchProject(task.projectId, ts)

  const updated = deps.requireTask(task.id)
  const outbox = enqueueOutboxRow(
    deps.db,
    task.id,
    nextVersion,
    'locked_spec',
    {
      taskId: task.id,
      projectId: task.projectId,
      specVersion: nextVersion,
      specHash,
      specText,
      acceptanceItems: nextItems,
    },
    ts,
  )

  emit({
    type: 'task.spec_locked',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: nextVersion,
    payload: {
      previousSpecVersion: task.specVersion,
      specVersion: nextVersion,
      specHash,
      stage: updated.stage,
      outboxId: outbox.id,
      task: updated,
    },
  })
  emit({
    type: 'outbox.enqueued',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: nextVersion,
    payload: { outboxId: outbox.id, kind: outbox.kind },
  })
  return { task: updated, outbox }
}

export function bumpSpecVersionTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  input: {
    taskId: string
    reason: string
    newSpecText?: string
    returnToConfirm?: boolean
  },
): { task: TaskRecord; fencedRunIds: string[] } {
  const reason = assertNonEmptyString(input.reason, 'reason')
  const task = deps.requireTask(input.taskId)
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError('CONFLICT', `Cannot bump spec on terminal task "${task.id}"`, 409)
  }
  const nextVersion = task.specVersion + 1
  const ts = deps.nowFn()
  const runningRows = deps
    .stmt(
      `SELECT id FROM task_runs WHERE task_id = ? AND spec_version < ? AND status = 'running';`,
    )
    .all(task.id, nextVersion) as Record<string, unknown>[]
  const fencedRunIds = runningRows.map((r) => String(r.id))

  if (fencedRunIds.length > 0) {
    deps
      .stmt(
        `UPDATE task_runs
         SET status = 'rejected_stale_spec', finished_at = ?
         WHERE task_id = ? AND spec_version < ? AND status = 'running';`,
      )
      .run(ts, task.id, nextVersion)
  }

  supersedeApprovalsTx(deps.db, { taskId: task.id, reason: `task_spec_bumped:${reason}`, nowMs: ts })

  const nextSpecText = input.newSpecText !== undefined ? input.newSpecText : task.lockedSpecText
  const nextSpecHash =
    input.newSpecText !== undefined ? normalizeTextHash(input.newSpecText) : task.lockedSpecHash
  const nextStage: TaskStage = input.returnToConfirm ? 'confirm' : task.stage

  deps
    .stmt(
      `UPDATE tasks
       SET spec_version = ?, locked_spec_text = ?, locked_spec_hash = ?,
           stage = ?, paused = 0, paused_at = NULL, claimed_by_node_id = ?,
           stopped_reason = ?, stopped_node_id = ?, circuit_breaker_reason = ?, updated_at = ?
       WHERE id = ?;`,
    )
    .run(
      nextVersion,
      nextSpecText,
      nextSpecHash,
      nextStage,
      nextStage === 'confirm' ? null : task.claimedByNodeId,
      nextStage === 'confirm' ? null : task.stoppedReason,
      nextStage === 'confirm' ? null : task.stoppedNodeId,
      nextStage === 'confirm' ? null : task.circuitBreakerReason,
      ts,
      task.id,
    )
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)

  emit({
    type: 'task.spec_bumped',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: nextVersion,
    payload: {
      previousSpecVersion: task.specVersion,
      specVersion: nextVersion,
      reason,
      fencedRunIds,
      stage: updated.stage,
      task: updated,
    },
  })
  return { task: updated, fencedRunIds }
}

export function claimTaskTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  input: { taskId: string; nodeId: string; expectedSpecVersion: number },
): TaskRecord {
  const nodeId = assertNonEmptyString(input.nodeId, 'nodeId')
  const task = deps.requireTask(input.taskId)
  assertSpecVersionFence(task, input.expectedSpecVersion)
  if (task.stage !== 'queued' && task.stage !== 'developing') {
    throw new BoardDomainError(
      'INVALID_STAGE_TRANSITION',
      `Cannot claim task "${task.id}" in stage "${task.stage}"`,
      409,
    )
  }
  if (task.stoppedReason) {
    throw new BoardDomainError(
      'TASK_STOPPED_OFFLINE',
      `Task "${task.id}" is stopped offline (${task.stoppedReason})`,
      409,
    )
  }
  if (task.stage === 'developing' && task.claimedByNodeId && task.claimedByNodeId !== nodeId) {
    throw new BoardDomainError(
      'CONFLICT',
      `Task "${task.id}" is already claimed by node "${task.claimedByNodeId}"`,
      409,
      { taskId: task.id, claimedByNodeId: task.claimedByNodeId, requestedNodeId: nodeId },
    )
  }
  const ts = deps.nowFn()
  const res = deps
    .stmt(
      `UPDATE tasks
       SET stage = 'developing', claimed_by_node_id = ?, assigned_node_id = ?, updated_at = ?
       WHERE id = ? AND spec_version = ? AND stopped_reason IS NULL
         AND (stage = 'queued' OR (stage = 'developing' AND (claimed_by_node_id IS NULL OR claimed_by_node_id = ?)));`,
    )
    .run(nodeId, nodeId, ts, task.id, input.expectedSpecVersion, nodeId)
  if (Number(res.changes ?? 0) !== 1) {
    throw new BoardDomainError(
      'CONFLICT',
      `Atomic claim CAS failed for task "${task.id}"`,
      409,
      { taskId: task.id, nodeId },
    )
  }
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.claimed',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { nodeId, fromStage: task.stage, toStage: updated.stage, task: updated },
  })
  return updated
}

export function transitionStageTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  input: {
    taskId: string
    toStage: TaskStage
    expectedSpecVersion?: number
    reason?: string
  },
): TaskRecord {
  const task = deps.requireTask(input.taskId)
  if (input.expectedSpecVersion !== undefined) {
    assertSpecVersionFence(task, input.expectedSpecVersion)
  }
  assertLegalStageTransition(task, input.toStage)

  if (input.toStage === 'verifying' || input.toStage === 'done') {
    const substepRows = deps
      .stmt('SELECT * FROM task_substeps WHERE task_id = ? ORDER BY created_at ASC, id ASC;')
      .all(task.id) as Record<string, unknown>[]
    assertSubstepsJoinBarrier(task.id, input.toStage, substepRows.map(decodeSubstepRow))
  }

  const ts = deps.nowFn()
  const clearClaim =
    input.toStage === 'confirm' ||
    input.toStage === 'queued' ||
    input.toStage === 'done' ||
    input.toStage === 'cancelled'
  const resetConfirm = input.toStage === 'confirm'
  deps
    .stmt(
      `UPDATE tasks
       SET stage = ?, paused = 0, paused_at = NULL, claimed_by_node_id = ?,
           stopped_reason = ?, stopped_node_id = ?, circuit_breaker_reason = ?, updated_at = ?
       WHERE id = ?;`,
    )
    .run(
      input.toStage,
      clearClaim ? null : task.claimedByNodeId,
      resetConfirm ? null : task.stoppedReason,
      resetConfirm ? null : task.stoppedNodeId,
      resetConfirm ? null : task.circuitBreakerReason,
      ts,
      task.id,
    )
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.stage_changed',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: {
      fromStage: task.stage,
      toStage: updated.stage,
      reason: input.reason ?? null,
      task: updated,
    },
  })
  return updated
}

export function pauseTaskTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  taskId: string,
  reason?: string,
): TaskRecord {
  const task = deps.requireTask(taskId)
  assertCanPause(task)
  const ts = deps.nowFn()
  deps
    .stmt('UPDATE tasks SET paused = 1, paused_at = ?, updated_at = ? WHERE id = ?;')
    .run(ts, ts, task.id)
  supersedeApprovalsTx(deps.db, {
    taskId: task.id,
    reason: reason ? `task_paused:${reason}` : 'task_paused',
    nowMs: ts,
  })
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.paused',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { stage: updated.stage, reason: reason ?? null, task: updated },
  })
  return updated
}

export function resumeTaskTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  taskId: string,
): TaskRecord {
  const task = deps.requireTask(taskId)
  assertCanResume(task)
  const ts = deps.nowFn()
  deps
    .stmt('UPDATE tasks SET paused = 0, paused_at = NULL, updated_at = ? WHERE id = ?;')
    .run(ts, task.id)
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.resumed',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { stage: updated.stage, task: updated },
  })
  return updated
}

export function markStoppedOfflineTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  taskId: string,
  nodeId: string,
  reason: string,
): TaskRecord {
  const cleanNode = assertNonEmptyString(nodeId, 'nodeId')
  const cleanReason = assertNonEmptyString(reason, 'reason')
  const task = deps.requireTask(taskId)
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError('CONFLICT', `Task "${taskId}" is already terminal`, 409)
  }
  const ts = deps.nowFn()
  deps
    .stmt('UPDATE tasks SET stopped_reason = ?, stopped_node_id = ?, updated_at = ? WHERE id = ?;')
    .run(cleanReason, cleanNode, ts, task.id)
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.stopped_offline',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { nodeId: cleanNode, reason: cleanReason, stage: updated.stage, task: updated },
  })
  return updated
}

export function reassignStoppedTaskTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  taskId: string,
  newNodeId: string,
): TaskRecord {
  const cleanNode = assertNonEmptyString(newNodeId, 'newNodeId')
  const task = deps.requireTask(taskId)
  if (!task.stoppedReason) {
    throw new BoardDomainError('CONFLICT', `Task "${taskId}" is not stopped offline`, 409)
  }
  const ts = deps.nowFn()
  if (task.stage === 'verifying') {
    deps
      .stmt(
        'UPDATE tasks SET stopped_reason = NULL, stopped_node_id = NULL, reviewer_node_id = ?, updated_at = ? WHERE id = ?;',
      )
      .run(cleanNode, ts, task.id)
  } else {
    deps
      .stmt(
        'UPDATE tasks SET stopped_reason = NULL, stopped_node_id = NULL, assigned_node_id = ?, claimed_by_node_id = ?, updated_at = ? WHERE id = ?;',
      )
      .run(cleanNode, task.claimedByNodeId ? cleanNode : null, ts, task.id)
  }
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.reassigned',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { previousNodeId: task.stoppedNodeId, newNodeId: cleanNode, task: updated },
  })
  return updated
}

export function cancelTaskTx(
  deps: StoreTaskDeps,
  emit: StoreEmitFn,
  taskId: string,
  reason?: string,
): TaskRecord {
  const task = deps.requireTask(taskId)
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError('CONFLICT', `Task "${taskId}" is already in "${task.stage}"`, 409)
  }
  const ts = deps.nowFn()
  deps
    .stmt(
      `UPDATE tasks SET stage = 'cancelled', paused = 0, paused_at = NULL,
       stopped_reason = NULL, stopped_node_id = NULL, claimed_by_node_id = NULL, updated_at = ? WHERE id = ?;`,
    )
    .run(ts, task.id)
  deps
    .stmt(
      `UPDATE task_runs SET status = 'failed', summary = COALESCE(summary, 'Task cancelled'), finished_at = ? WHERE task_id = ? AND status = 'running';`,
    )
    .run(ts, task.id)
  supersedeApprovalsTx(deps.db, {
    taskId: task.id,
    reason: reason ? `task_cancelled:${reason}` : 'task_cancelled',
    nowMs: ts,
  })
  deps.touchProject(task.projectId, ts)
  const updated = deps.requireTask(task.id)
  emit({
    type: 'task.cancelled',
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { fromStage: task.stage, reason: reason ?? null, task: updated },
  })
  return updated
}
