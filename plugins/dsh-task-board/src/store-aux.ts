import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { assertDistinctReviewSession, assertSpecVersionFence, isTaskActive } from './state-machine.js'
import { supersedeApprovalsTx } from './store-approvals.js'
import {
  assertNonEmptyString,
  decodeEventRow,
  decodeMessageRow,
  decodeNodeRow,
  decodeOutboxRow,
  decodePreviewRow,
  decodeProjectRow,
  decodeRunRow,
  decodeTaskRow,
  type StoreEmitFn,
} from './store-decoders.js'
import {
  BoardDomainError,
  COMPLETE_RUN_OUTCOMES,
  HARNESS_NODE_KINDS,
  NODE_CONN_STATES,
  TASK_MESSAGE_SENDER_KINDS,
  TASK_RUN_ROLES,
  isCompleteRunOutcome,
  isHarnessNodeKind,
  isTaskMessageSenderKind,
  isTaskRunRole,
  type AppendMessageInput,
  type BoardEventRecord,
  type CompleteRunInput,
  type CompleteRunResult,
  type CreateProjectInput,
  type HarnessNodeRecord,
  type MemoryOutboxKind,
  type MemoryOutboxRecord,
  type NodeLoadState,
  type PreviewKind,
  type PreviewRegistrationRecord,
  type ProjectRecord,
  type RegisterRunInput,
  type TaskMessageRecord,
  type TaskRecord,
  type TaskRunRecord,
  type UpsertNodeInput,
} from './types.js'

export interface StoreAuxDeps {
  db: DatabaseSync
  nowFn: () => number
  requireTask: (id: string) => TaskRecord
  touchTaskAndProject: (taskId: string, projectId: string, ts: number) => void
}

export function requireRunRow(db: DatabaseSync, id: string): TaskRunRecord {
  const row = db.prepare('SELECT * FROM task_runs WHERE id = ?;').get(id) as
    | Record<string, unknown>
    | undefined
  if (!row) {
    throw new BoardDomainError('NOT_FOUND', `Task run "${id}" not found`, 404)
  }
  return decodeRunRow(row)
}

export function registerRunTx(
  deps: StoreAuxDeps,
  emit: StoreEmitFn,
  input: RegisterRunInput,
): TaskRunRecord {
  if (!isTaskRunRole(input.role)) {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `Invalid run role "${String(input.role)}". Allowed values: ${TASK_RUN_ROLES.join(', ')}`,
      400,
    )
  }
  const nodeId = assertNonEmptyString(input.nodeId, 'nodeId')
  const sessionId = assertNonEmptyString(input.sessionId, 'sessionId')
  const id = input.id?.trim() || `run_${randomUUID().slice(0, 8)}`

  const task = deps.requireTask(input.taskId)
  assertSpecVersionFence(task, input.specVersion)
  if (input.role === 'review') {
    assertDistinctReviewSession(input.implementerSessionId, sessionId)
    const implRows = deps.db
      .prepare(
        `SELECT session_id FROM task_runs
         WHERE task_id = ? AND spec_version = ? AND role = 'implement';`,
      )
      .all(task.id, input.specVersion) as Record<string, unknown>[]
    for (const row of implRows) {
      assertDistinctReviewSession(String(row.session_id), sessionId)
    }
  }
  const ts = deps.nowFn()
  deps.db
    .prepare(
      `INSERT INTO task_runs (id, task_id, spec_version, role, node_id, session_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?);`,
    )
    .run(id, task.id, input.specVersion, input.role, nodeId, sessionId, ts)
  const run = requireRunRow(deps.db, id)
  emit({
    type: 'task.run_registered',
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { run },
  })
  return run
}

export function completeRunTx(
  deps: StoreAuxDeps,
  emit: StoreEmitFn,
  input: CompleteRunInput,
): CompleteRunResult {
  if (!isCompleteRunOutcome(input.outcome)) {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `Invalid run outcome "${String(input.outcome)}". Allowed values: ${COMPLETE_RUN_OUTCOMES.join(', ')}`,
      400,
    )
  }
  const existing = requireRunRow(deps.db, input.runId)
  const task = deps.requireTask(existing.taskId)
  const ts = deps.nowFn()

  if (input.submittedSpecVersion !== task.specVersion || existing.specVersion !== task.specVersion) {
    deps.db
      .prepare(
        `UPDATE task_runs
         SET status = 'rejected_stale_spec', summary = ?, artifact_hash = ?, finished_at = ?
         WHERE id = ?;`,
      )
      .run(
        input.summary ?? 'Rejected by specVersion fence',
        input.artifactHash ?? null,
        ts,
        existing.id,
      )
    const rejected = requireRunRow(deps.db, existing.id)
    emit({
      type: 'task.run_rejected_stale_spec',
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        runId: rejected.id,
        runSpecVersion: existing.specVersion,
        submittedSpecVersion: input.submittedSpecVersion,
        currentSpecVersion: task.specVersion,
      },
    })
    return {
      accepted: false,
      code: 'STALE_SPEC_VERSION',
      currentSpecVersion: task.specVersion,
      submittedSpecVersion: input.submittedSpecVersion,
      run: rejected,
    }
  }

  deps.db
    .prepare(
      `UPDATE task_runs
       SET status = ?, summary = ?, artifact_hash = ?, finished_at = ?
       WHERE id = ?;`,
    )
    .run(input.outcome, input.summary ?? null, input.artifactHash ?? null, ts, existing.id)
  deps.touchTaskAndProject(task.id, task.projectId, ts)
  const completed = requireRunRow(deps.db, existing.id)
  emit({
    type: 'task.run_completed',
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { run: completed },
  })
  return { accepted: true, run: completed }
}

export function appendMessageTx(
  deps: StoreAuxDeps,
  emit: StoreEmitFn,
  input: AppendMessageInput,
): TaskMessageRecord {
  if (!isTaskMessageSenderKind(input.senderKind)) {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `Invalid senderKind "${String(input.senderKind)}". Allowed values: ${TASK_MESSAGE_SENDER_KINDS.join(', ')}`,
      400,
    )
  }
  const content = assertNonEmptyString(input.content, 'message.content')
  const senderId = assertNonEmptyString(input.senderId, 'message.senderId')
  const id = input.id?.trim() || `msg_${randomUUID().slice(0, 8)}`

  const task = deps.requireTask(input.taskId)
  const ts = deps.nowFn()
  deps.db
    .prepare(
      `INSERT INTO task_messages (
        id, task_id, spec_version, sender_kind, sender_id, sender_session_id,
        target_recipients_json, reply_to_message_id, content, attachments_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    )
    .run(
      id,
      task.id,
      task.specVersion,
      input.senderKind,
      senderId,
      input.senderSessionId ?? null,
      JSON.stringify(input.targetRecipients ?? []),
      input.replyToMessageId ?? null,
      content,
      JSON.stringify(input.attachments ?? []),
      ts,
    )
  deps.touchTaskAndProject(task.id, task.projectId, ts)
  const row = deps.db.prepare('SELECT * FROM task_messages WHERE id = ?;').get(id) as Record<
    string,
    unknown
  >
  const msg = decodeMessageRow(row)
  emit({
    type: 'task.message_added',
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { message: msg },
  })
  return msg
}

export function registerPreviewTx(
  deps: StoreAuxDeps,
  emit: StoreEmitFn,
  input: {
    id?: string
    taskId: string
    kind: PreviewKind
    capTokenHash: string
    port?: number | null
    pid?: number | null
    processStartedAt?: number | null
    round?: number
    artifactHash?: string | null
  },
): PreviewRegistrationRecord {
  const capTokenHash = assertNonEmptyString(input.capTokenHash, 'capTokenHash')
  const id = input.id?.trim() || `prev_${randomUUID().slice(0, 8)}`
  const task = deps.requireTask(input.taskId)
  const ts = deps.nowFn()
  deps.db
    .prepare(
      `INSERT INTO preview_registrations (
        id, task_id, kind, cap_token_hash, port, pid, process_started_at,
        round, artifact_hash, status, last_accessed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?);`,
    )
    .run(
      id,
      task.id,
      input.kind,
      capTokenHash,
      input.port ?? null,
      input.pid ?? null,
      input.processStartedAt ?? null,
      input.round ?? 1,
      input.artifactHash ?? null,
      ts,
      ts,
    )
  const row = deps.db
    .prepare('SELECT * FROM preview_registrations WHERE id = ?;')
    .get(id) as Record<string, unknown>
  const preview = decodePreviewRow(row)
  emit({
    type: 'preview.registered',
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { preview },
  })
  return preview
}

export function enqueueOutboxRow(
  db: DatabaseSync,
  taskId: string,
  specVersion: number,
  kind: MemoryOutboxKind,
  payload: Record<string, unknown>,
  createdAt: number,
): MemoryOutboxRecord {
  const res = db
    .prepare(
      `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
       VALUES (?, ?, ?, ?, 'pending', 0, 0, ?);`,
    )
    .run(taskId, specVersion, kind, JSON.stringify(payload), createdAt)
  const row = db
    .prepare('SELECT * FROM memory_outbox WHERE id = ?;')
    .get(Number(res.lastInsertRowid)) as Record<string, unknown>
  return decodeOutboxRow(row)
}

export function pruneBoardEventsTx(
  db: DatabaseSync,
  nowFn: () => number,
  retentionMs: number,
  maxRows: number,
): { deletedCount: number; minRetainedEventId: number } {
  const safeRetention = Math.max(0, Math.floor(retentionMs))
  const safeMaxRows = Math.max(1, Math.floor(maxRows))
  const cutoffTs = nowFn() - safeRetention
  let deletedCount = 0

  if (safeRetention > 0) {
    const expired = db
      .prepare(
        `DELETE FROM board_events
         WHERE event_id IN (
           SELECT event_id FROM board_events
           WHERE created_at < ?
           ORDER BY created_at ASC, event_id ASC
           LIMIT 5000
         );`,
      )
      .run(cutoffTs)
    deletedCount += Number(expired.changes ?? 0)
  }

  const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM board_events;').get() as
    | Record<string, unknown>
    | undefined
  const total = Number(totalRow?.cnt ?? 0)
  if (total > safeMaxRows) {
    const excess = total - safeMaxRows
    const trimmed = db
      .prepare(
        `DELETE FROM board_events
         WHERE event_id IN (
           SELECT event_id FROM board_events
           ORDER BY created_at ASC, event_id ASC
           LIMIT ?
         );`,
      )
      .run(excess)
    deletedCount += Number(trimmed.changes ?? 0)
  }

  const minRow = db
    .prepare('SELECT COALESCE(MIN(event_id), 0) AS min_id FROM board_events;')
    .get() as Record<string, unknown> | undefined
  return { deletedCount, minRetainedEventId: Number(minRow?.min_id ?? 0) }
}

export function queryEventsAfter(
  db: DatabaseSync,
  afterEventId: number,
  options: { limit?: number; projectId?: string; taskId?: string } = {},
): BoardEventRecord[] {
  const cursor = Number.isFinite(afterEventId) && afterEventId >= 0 ? Math.floor(afterEventId) : 0
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000))
  const clauses = ['event_id > ?']
  const params: (string | number)[] = [cursor]
  if (options.projectId) {
    clauses.push('project_id = ?')
    params.push(options.projectId)
  }
  if (options.taskId) {
    clauses.push('task_id = ?')
    params.push(options.taskId)
  }
  params.push(limit)
  const rows = db
    .prepare(`SELECT * FROM board_events WHERE ${clauses.join(' AND ')} ORDER BY event_id ASC LIMIT ?;`)
    .all(...params) as Record<string, unknown>[]
  return rows.map(decodeEventRow)
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function hasNodeSemanticDiff(prev: HarnessNodeRecord, next: HarnessNodeRecord): boolean {
  return (
    prev.displayName !== next.displayName ||
    prev.kind !== next.kind ||
    prev.connState !== next.connState ||
    prev.loadState !== next.loadState ||
    prev.maxConcurrency !== next.maxConcurrency ||
    prev.errorReason !== next.errorReason ||
    !arraysEqual(prev.declaredCapabilities, next.declaredCapabilities) ||
    !arraysEqual(prev.verifiedCapabilities, next.verifiedCapabilities)
  )
}

export function upsertNodeTx(
  db: DatabaseSync,
  nowFn: () => number,
  emit: StoreEmitFn,
  input: UpsertNodeInput,
): HarnessNodeRecord {
  const id = assertNonEmptyString(input.id, 'node.id')
  const displayName = assertNonEmptyString(input.displayName, 'node.displayName')
  if (!isHarnessNodeKind(input.kind)) {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `Invalid node.kind "${String(input.kind)}". Allowed values: ${HARNESS_NODE_KINDS.join(', ')}`,
      400,
    )
  }
  if (!NODE_CONN_STATES.includes(input.connState)) {
    throw new BoardDomainError('INVALID_INPUT', `Invalid connState "${String(input.connState)}"`, 400)
  }
  const loadState: NodeLoadState = input.loadState === 'busy' ? 'busy' : 'idle'

  const ts = nowFn()
  const existingRow = db.prepare('SELECT * FROM harness_nodes WHERE id = ?;').get(id) as
    | Record<string, unknown>
    | undefined
  const existing = existingRow ? decodeNodeRow(existingRow) : null
  const maxConcurrency = input.maxConcurrency ?? existing?.maxConcurrency ?? 1
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64) {
    throw new BoardDomainError('INVALID_INPUT', 'maxConcurrency must be an integer between 1 and 64', 400)
  }
  const createdAt = existing?.createdAt ?? ts
  db.prepare(
    `INSERT INTO harness_nodes (
      id, display_name, kind, conn_state, load_state,
      declared_capabilities_json, verified_capabilities_json,
      max_concurrency, error_reason, last_heartbeat_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name,
      kind = excluded.kind,
      conn_state = excluded.conn_state,
      load_state = excluded.load_state,
      declared_capabilities_json = excluded.declared_capabilities_json,
      verified_capabilities_json = excluded.verified_capabilities_json,
      max_concurrency = excluded.max_concurrency,
      error_reason = excluded.error_reason,
      last_heartbeat_at = excluded.last_heartbeat_at,
      updated_at = excluded.updated_at;`,
  ).run(
    id,
    displayName,
    input.kind,
    input.connState,
    loadState,
    JSON.stringify(input.declaredCapabilities ?? existing?.declaredCapabilities ?? []),
    JSON.stringify(input.verifiedCapabilities ?? existing?.verifiedCapabilities ?? []),
    maxConcurrency,
    input.errorReason ?? null,
    input.lastHeartbeatAt ?? existing?.lastHeartbeatAt ?? null,
    createdAt,
    ts,
  )
  const updatedRow = db.prepare('SELECT * FROM harness_nodes WHERE id = ?;').get(id) as
    | Record<string, unknown>
    | undefined
  if (!updatedRow) {
    throw new BoardDomainError('NOT_FOUND', `Harness node "${id}" not found`, 404)
  }
  const updated = decodeNodeRow(updatedRow)
  // Silent heartbeats: only emit `node.upserted` when semantic node state actually changed
  if (!existing || hasNodeSemanticDiff(existing, updated)) {
    emit({ type: 'node.upserted', payload: { node: updated } })
  }
  return updated
}

export function createProjectTx(
  db: DatabaseSync,
  nowFn: () => number,
  emit: StoreEmitFn,
  input: CreateProjectInput,
): ProjectRecord {
  const name = assertNonEmptyString(input.name, 'project.name')
  const rootPath = assertNonEmptyString(input.rootPath, 'project.rootPath')
  const id = input.id?.trim() || `proj_${randomUUID().slice(0, 8)}`
  const ts = nowFn()
  try {
    db.prepare(
      `INSERT INTO projects (id, name, root_path, is_git_repo, default_branch, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?);`,
    ).run(id, name, rootPath, input.isGitRepo === false ? 0 : 1, input.defaultBranch ?? null, ts, ts)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/UNIQUE/i.test(msg)) {
      throw new BoardDomainError(
        'CONFLICT',
        `Project with id "${id}" or rootPath "${rootPath}" already exists`,
        409,
      )
    }
    throw err
  }
  const row = db.prepare('SELECT * FROM projects WHERE id = ?;').get(id) as
    | Record<string, unknown>
    | undefined
  if (!row) {
    throw new BoardDomainError('NOT_FOUND', `Project "${id}" not found`, 404)
  }
  const created = decodeProjectRow(row)
  emit({ type: 'project.created', projectId: created.id, payload: { project: created } })
  return created
}

export function removeProjectTx(
  db: DatabaseSync,
  nowFn: () => number,
  emit: StoreEmitFn,
  projectId: string,
  options: { cascadeAction?: 'cancel_active' } = {},
): { project: ProjectRecord; cancelledTaskIds: string[] } {
  const existingRow = db.prepare('SELECT * FROM projects WHERE id = ?;').get(projectId) as
    | Record<string, unknown>
    | undefined
  if (!existingRow) {
    throw new BoardDomainError('NOT_FOUND', `Project "${projectId}" not found`, 404)
  }
  const taskRows = db.prepare('SELECT * FROM tasks WHERE project_id = ?;').all(projectId) as Record<
    string,
    unknown
  >[]
  const activeTasks = taskRows.map(decodeTaskRow).filter((t) => isTaskActive(t.stage))

  if (activeTasks.length > 0 && options.cascadeAction !== 'cancel_active') {
    throw new BoardDomainError(
      'PROJECT_HAS_ACTIVE_TASKS',
      `Project "${projectId}" still has ${activeTasks.length} active task(s); confirm cascadeAction="cancel_active" or complete them first`,
      409,
      { projectId, activeTaskIds: activeTasks.map((t) => t.id) },
    )
  }

  const ts = nowFn()
  const cancelledTaskIds: string[] = []
  for (const active of activeTasks) {
    db.prepare(
      `UPDATE tasks
       SET stage = 'cancelled', paused = 0, paused_at = NULL, stopped_reason = NULL,
           stopped_node_id = NULL, claimed_by_node_id = NULL, updated_at = ?
       WHERE id = ?;`,
    ).run(ts, active.id)
    db.prepare(
      `UPDATE task_runs
       SET status = 'failed', summary = COALESCE(summary, 'Project removed'), finished_at = ?
       WHERE task_id = ? AND status = 'running';`,
    ).run(ts, active.id)
    supersedeApprovalsTx(db, { taskId: active.id, reason: 'project_removed', nowMs: ts })
    cancelledTaskIds.push(active.id)
    emit({
      type: 'task.cancelled',
      projectId,
      taskId: active.id,
      specVersion: active.specVersion,
      payload: { reason: 'project_removed', fromStage: active.stage },
    })
  }

  db.prepare("UPDATE projects SET status = 'archived', updated_at = ? WHERE id = ?;").run(
    ts,
    projectId,
  )
  const archivedRow = db.prepare('SELECT * FROM projects WHERE id = ?;').get(projectId) as Record<
    string,
    unknown
  >
  const archived = decodeProjectRow(archivedRow)
  emit({
    type: 'project.removed',
    projectId,
    payload: { project: archived, cancelledTaskIds },
  })
  return { project: archived, cancelledTaskIds }
}
