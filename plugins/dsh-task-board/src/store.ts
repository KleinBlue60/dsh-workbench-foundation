import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureParentDir, initializeDatabase, resolveDefaultDbPath } from './schema.js'
import {
  assertCanPause,
  assertCanResume,
  assertLegalStageTransition,
  assertSpecVersionFence,
  isTaskActive,
  normalizeTextHash,
} from './state-machine.js'
import {
  appendMessageTx,
  completeRunTx,
  createProjectTx,
  enqueueOutboxRow,
  queryEventsAfter,
  registerPreviewTx,
  registerRunTx,
  removeProjectTx,
  upsertNodeTx,
  type StoreAuxDeps,
} from './store-aux.js'
import {
  assertNonEmptyString,
  decodeMessageRow,
  decodeNodeRow,
  decodeOutboxRow,
  decodePreviewRow,
  decodeProjectRow,
  decodeRunRow,
  decodeTaskRow,
  type PendingEventInput,
  type StoreEmitFn,
} from './store-decoders.js'
import {
  BoardDomainError,
  type AppendMessageInput,
  type BoardEventRecord,
  type CompleteRunInput,
  type CompleteRunResult,
  type CreateProjectInput,
  type CreateTaskInput,
  type HarnessNodeRecord,
  type MemoryOutboxRecord,
  type PreviewKind,
  type PreviewRegistrationRecord,
  type ProjectRecord,
  type RegisterRunInput,
  type TaskAcceptanceItem,
  type TaskMessageRecord,
  type TaskRecord,
  type TaskRunRecord,
  type TaskStage,
  type UpsertNodeInput,
} from './types.js'

export interface TaskBoardStoreOptions {
  dbPath?: string
  dshHome?: string
  onEvent?: (event: BoardEventRecord) => void
  now?: () => number
}

export class TaskBoardStore {
  readonly dbPath: string
  readonly journalMode: string
  private readonly db: DatabaseSync
  private readonly nowFn: () => number
  private readonly auxDeps: StoreAuxDeps
  private onEvent?: (event: BoardEventRecord) => void
  private closed = false

  constructor(options: TaskBoardStoreOptions = {}) {
    this.dbPath = options.dbPath ?? resolveDefaultDbPath(options.dshHome)
    this.nowFn = options.now ?? (() => Date.now())
    this.onEvent = options.onEvent
    ensureParentDir(this.dbPath)
    this.db = new DatabaseSync(this.dbPath)
    const init = initializeDatabase(this.db, this.dbPath === ':memory:')
    this.journalMode = init.journalMode
    this.auxDeps = {
      db: this.db,
      nowFn: this.nowFn,
      requireTask: (id) => this.requireTaskInternal(id),
      touchTaskAndProject: (taskId, projectId, ts) =>
        this.touchTaskAndProjectInternal(taskId, projectId, ts),
    }
  }

  setEventListener(listener: ((event: BoardEventRecord) => void) | undefined): void {
    this.onEvent = listener
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new BoardDomainError('CONFLICT', 'TaskBoardStore is already closed', 503)
    }
  }

  /** Executes a read-only query against the underlying SQLite handle while enforcing open-state. */
  readControl<T>(fn: (db: DatabaseSync, now: () => number) => T): T {
    this.assertOpen()
    return fn(this.db, this.nowFn)
  }

  /** Executes an atomic `BEGIN IMMEDIATE` transaction emitting committed events to SSE/listeners. */
  writeControlTx<T>(fn: (db: DatabaseSync, emit: StoreEmitFn, now: () => number) => T): T {
    return this.runTransaction((emit) => fn(this.db, emit, this.nowFn))
  }

  private runTransaction<T>(fn: (emit: StoreEmitFn) => T): T {
    this.assertOpen()
    const committedEvents: BoardEventRecord[] = []
    const emit: StoreEmitFn = (ev: PendingEventInput) => {
      const createdAt = this.nowFn()
      const res = this.db
        .prepare(
          `INSERT INTO board_events (type, project_id, task_id, spec_version, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?);`,
        )
        .run(
          ev.type,
          ev.projectId ?? null,
          ev.taskId ?? null,
          ev.specVersion ?? null,
          JSON.stringify(ev.payload),
          createdAt,
        )
      const record: BoardEventRecord = {
        eventId: Number(res.lastInsertRowid),
        type: ev.type,
        projectId: ev.projectId ?? null,
        taskId: ev.taskId ?? null,
        specVersion: ev.specVersion ?? null,
        payload: ev.payload,
        createdAt,
      }
      committedEvents.push(record)
      return record
    }

    this.db.exec('BEGIN IMMEDIATE;')
    let result: T
    try {
      result = fn(emit)
      this.db.exec('COMMIT;')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;')
      } catch {
        // Ignore secondary rollback error
      }
      throw err
    }

    if (this.onEvent) {
      for (const ev of committedEvents) {
        this.onEvent(ev)
      }
    }
    return result
  }

  // ── Harness Nodes ──────────────────────────────────────────────────────────

  upsertNode(input: UpsertNodeInput): HarnessNodeRecord {
    return this.runTransaction((emit) => upsertNodeTx(this.db, this.nowFn, emit, input))
  }

  getNode(id: string): HarnessNodeRecord | null {
    this.assertOpen()
    return this.getNodeInternal(id)
  }

  listNodes(): HarnessNodeRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM harness_nodes ORDER BY kind ASC, id ASC;')
      .all() as Record<string, unknown>[]
    return rows.map(decodeNodeRow)
  }

  // ── Projects ───────────────────────────────────────────────────────────────

  createProject(input: CreateProjectInput): ProjectRecord {
    return this.runTransaction((emit) => createProjectTx(this.db, this.nowFn, emit, input))
  }

  getProject(id: string): ProjectRecord | null {
    this.assertOpen()
    return this.getProjectInternal(id)
  }

  listProjects(): ProjectRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY updated_at DESC, id ASC;')
      .all() as Record<string, unknown>[]
    return rows.map(decodeProjectRow)
  }

  removeProject(
    projectId: string,
    options: { cascadeAction?: 'cancel_active' } = {},
  ): { project: ProjectRecord; cancelledTaskIds: string[] } {
    return this.runTransaction((emit) =>
      removeProjectTx(this.db, this.nowFn, emit, projectId, options),
    )
  }

  // ── Tasks & SpecVersion Fencing ────────────────────────────────────────────

  createTask(input: CreateTaskInput): TaskRecord {
    const projectId = assertNonEmptyString(input.projectId, 'task.projectId')
    const title = assertNonEmptyString(input.title, 'task.title')
    const id = input.id?.trim() || `task_${randomUUID().slice(0, 8)}`

    return this.runTransaction((emit) => {
      const project = this.requireProjectInternal(projectId)
      if (project.status !== 'active') {
        throw new BoardDomainError('CONFLICT', `Project "${projectId}" is archived`, 409)
      }
      const ts = this.nowFn()
      this.db
        .prepare(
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
      this.touchProjectInternal(projectId, ts)
      const created = this.requireTaskInternal(id)
      emit({
        type: 'task.created',
        projectId,
        taskId: created.id,
        specVersion: created.specVersion,
        payload: { task: created },
      })
      return created
    })
  }

  getTask(id: string): TaskRecord | null {
    this.assertOpen()
    return this.getTaskInternal(id)
  }

  listTasks(filter: { projectId?: string; stage?: TaskStage } = {}): TaskRecord[] {
    this.assertOpen()
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (filter.projectId) {
      clauses.push('project_id = ?')
      params.push(filter.projectId)
    }
    if (filter.stage) {
      clauses.push('stage = ?')
      params.push(filter.stage)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY updated_at DESC, id ASC;`)
      .all(...params) as Record<string, unknown>[]
    return rows.map(decodeTaskRow)
  }

  lockSpec(input: {
    taskId: string
    specText: string
    acceptanceItems?: TaskAcceptanceItem[]
    autoQueue?: boolean
    expectedSpecVersion?: number
  }): { task: TaskRecord; outbox: MemoryOutboxRecord } {
    const specText = assertNonEmptyString(input.specText, 'specText')
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(input.taskId)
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
      const ts = this.nowFn()

      this.db
        .prepare(
          `UPDATE task_runs
           SET status = 'rejected_stale_spec', finished_at = ?
           WHERE task_id = ? AND spec_version < ? AND status = 'running';`,
        )
        .run(ts, task.id, nextVersion)

      this.db
        .prepare(
          `UPDATE tasks
           SET spec_version = ?, locked_spec_text = ?, locked_spec_hash = ?,
               stage = ?, acceptance_items_json = ?, updated_at = ?
           WHERE id = ?;`,
        )
        .run(nextVersion, specText, specHash, nextStage, JSON.stringify(nextItems), ts, task.id)
      this.touchProjectInternal(task.projectId, ts)

      const updated = this.requireTaskInternal(task.id)
      const outbox = enqueueOutboxRow(
        this.db,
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
    })
  }

  bumpSpecVersion(input: {
    taskId: string
    reason: string
    newSpecText?: string
    returnToConfirm?: boolean
  }): { task: TaskRecord; fencedRunIds: string[] } {
    const reason = assertNonEmptyString(input.reason, 'reason')
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(input.taskId)
      if (!isTaskActive(task.stage)) {
        throw new BoardDomainError('CONFLICT', `Cannot bump spec on terminal task "${task.id}"`, 409)
      }
      const nextVersion = task.specVersion + 1
      const ts = this.nowFn()
      const runningRows = this.db
        .prepare(
          `SELECT id FROM task_runs WHERE task_id = ? AND spec_version < ? AND status = 'running';`,
        )
        .all(task.id, nextVersion) as Record<string, unknown>[]
      const fencedRunIds = runningRows.map((r) => String(r.id))

      if (fencedRunIds.length > 0) {
        this.db
          .prepare(
            `UPDATE task_runs
             SET status = 'rejected_stale_spec', finished_at = ?
             WHERE task_id = ? AND spec_version < ? AND status = 'running';`,
          )
          .run(ts, task.id, nextVersion)
      }

      const nextSpecText = input.newSpecText !== undefined ? input.newSpecText : task.lockedSpecText
      const nextSpecHash =
        input.newSpecText !== undefined ? normalizeTextHash(input.newSpecText) : task.lockedSpecHash
      const nextStage: TaskStage = input.returnToConfirm ? 'confirm' : task.stage

      this.db
        .prepare(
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
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)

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
        },
      })
      return { task: updated, fencedRunIds }
    })
  }

  claimTask(input: { taskId: string; nodeId: string; expectedSpecVersion: number }): TaskRecord {
    const nodeId = assertNonEmptyString(input.nodeId, 'nodeId')
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(input.taskId)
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
      const ts = this.nowFn()
      this.db
        .prepare(
          `UPDATE tasks
           SET stage = 'developing', claimed_by_node_id = ?, assigned_node_id = ?, updated_at = ?
           WHERE id = ?;`,
        )
        .run(nodeId, nodeId, ts, task.id)
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.claimed',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { nodeId, fromStage: task.stage, toStage: updated.stage },
      })
      return updated
    })
  }

  transitionStage(input: {
    taskId: string
    toStage: TaskStage
    expectedSpecVersion?: number
    reason?: string
  }): TaskRecord {
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(input.taskId)
      if (input.expectedSpecVersion !== undefined) {
        assertSpecVersionFence(task, input.expectedSpecVersion)
      }
      assertLegalStageTransition(task, input.toStage)

      const ts = this.nowFn()
      const clearClaim =
        input.toStage === 'confirm' ||
        input.toStage === 'queued' ||
        input.toStage === 'done' ||
        input.toStage === 'cancelled'
      const resetConfirm = input.toStage === 'confirm'
      this.db
        .prepare(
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
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.stage_changed',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { fromStage: task.stage, toStage: updated.stage, reason: input.reason ?? null },
      })
      return updated
    })
  }

  pauseTask(taskId: string, reason?: string): TaskRecord {
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(taskId)
      assertCanPause(task)
      const ts = this.nowFn()
      this.db
        .prepare('UPDATE tasks SET paused = 1, paused_at = ?, updated_at = ? WHERE id = ?;')
        .run(ts, ts, task.id)
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.paused',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { stage: updated.stage, reason: reason ?? null },
      })
      return updated
    })
  }

  resumeTask(taskId: string): TaskRecord {
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(taskId)
      assertCanResume(task)
      const ts = this.nowFn()
      this.db
        .prepare('UPDATE tasks SET paused = 0, paused_at = NULL, updated_at = ? WHERE id = ?;')
        .run(ts, task.id)
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.resumed',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { stage: updated.stage },
      })
      return updated
    })
  }

  markStoppedOffline(taskId: string, nodeId: string, reason: string): TaskRecord {
    const cleanNode = assertNonEmptyString(nodeId, 'nodeId')
    const cleanReason = assertNonEmptyString(reason, 'reason')
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(taskId)
      if (!isTaskActive(task.stage)) {
        throw new BoardDomainError('CONFLICT', `Task "${taskId}" is already terminal`, 409)
      }
      const ts = this.nowFn()
      this.db
        .prepare(
          'UPDATE tasks SET stopped_reason = ?, stopped_node_id = ?, updated_at = ? WHERE id = ?;',
        )
        .run(cleanReason, cleanNode, ts, task.id)
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.stopped_offline',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { nodeId: cleanNode, reason: cleanReason, stage: updated.stage },
      })
      return updated
    })
  }

  reassignStoppedTask(taskId: string, newNodeId: string): TaskRecord {
    const cleanNode = assertNonEmptyString(newNodeId, 'newNodeId')
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(taskId)
      if (!task.stoppedReason) {
        throw new BoardDomainError('CONFLICT', `Task "${taskId}" is not stopped offline`, 409)
      }
      const ts = this.nowFn()
      if (task.stage === 'verifying') {
        this.db
          .prepare('UPDATE tasks SET stopped_reason = NULL, stopped_node_id = NULL, reviewer_node_id = ?, updated_at = ? WHERE id = ?;')
          .run(cleanNode, ts, task.id)
      } else {
        this.db
          .prepare('UPDATE tasks SET stopped_reason = NULL, stopped_node_id = NULL, assigned_node_id = ?, claimed_by_node_id = ?, updated_at = ? WHERE id = ?;')
          .run(cleanNode, task.claimedByNodeId ? cleanNode : null, ts, task.id)
      }
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.reassigned',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { previousNodeId: task.stoppedNodeId, newNodeId: cleanNode },
      })
      return updated
    })
  }

  cancelTask(taskId: string, reason?: string): TaskRecord {
    return this.runTransaction((emit) => {
      const task = this.requireTaskInternal(taskId)
      if (!isTaskActive(task.stage)) {
        throw new BoardDomainError('CONFLICT', `Task "${taskId}" is already in "${task.stage}"`, 409)
      }
      const ts = this.nowFn()
      this.db
        .prepare(
          `UPDATE tasks SET stage = 'cancelled', paused = 0, paused_at = NULL,
           stopped_reason = NULL, stopped_node_id = NULL, claimed_by_node_id = NULL, updated_at = ? WHERE id = ?;`,
        )
        .run(ts, task.id)
      this.db
        .prepare(
          `UPDATE task_runs SET status = 'failed', summary = COALESCE(summary, 'Task cancelled'), finished_at = ? WHERE task_id = ? AND status = 'running';`,
        )
        .run(ts, task.id)
      this.touchProjectInternal(task.projectId, ts)
      const updated = this.requireTaskInternal(task.id)
      emit({
        type: 'task.cancelled',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: { fromStage: task.stage, reason: reason ?? null },
      })
      return updated
    })
  }

  // ── Runs, Messages, Previews, Outbox, Events (delegated to store-aux) ─────

  registerRun(input: RegisterRunInput): TaskRunRecord {
    return this.runTransaction((emit) => registerRunTx(this.auxDeps, emit, input))
  }

  completeRun(input: CompleteRunInput): CompleteRunResult {
    return this.runTransaction((emit) => completeRunTx(this.auxDeps, emit, input))
  }

  listRuns(taskId: string): TaskRunRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at ASC, id ASC;')
      .all(taskId) as Record<string, unknown>[]
    return rows.map(decodeRunRow)
  }

  appendMessage(input: AppendMessageInput): TaskMessageRecord {
    return this.runTransaction((emit) => appendMessageTx(this.auxDeps, emit, input))
  }

  listMessages(taskId: string): TaskMessageRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC, id ASC;')
      .all(taskId) as Record<string, unknown>[]
    return rows.map(decodeMessageRow)
  }

  registerPreview(input: {
    id?: string
    taskId: string
    kind: PreviewKind
    capTokenHash: string
    port?: number | null
    pid?: number | null
    processStartedAt?: number | null
    round?: number
    artifactHash?: string | null
  }): PreviewRegistrationRecord {
    return this.runTransaction((emit) => registerPreviewTx(this.auxDeps, emit, input))
  }

  listPreviews(taskId?: string): PreviewRegistrationRecord[] {
    this.assertOpen()
    const rows = taskId
      ? (this.db
          .prepare('SELECT * FROM preview_registrations WHERE task_id = ? ORDER BY created_at DESC;')
          .all(taskId) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT * FROM preview_registrations ORDER BY created_at DESC;')
          .all() as Record<string, unknown>[])
    return rows.map(decodePreviewRow)
  }

  listPendingOutbox(limit = 50): MemoryOutboxRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare("SELECT * FROM memory_outbox WHERE status = 'pending' ORDER BY id ASC LIMIT ?;")
      .all(Math.max(1, Math.min(limit, 500))) as Record<string, unknown>[]
    return rows.map(decodeOutboxRow)
  }

  getLatestEventId(): number {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT COALESCE(MAX(event_id), 0) AS max_id FROM board_events;')
      .get() as Record<string, unknown> | undefined
    return Number(row?.max_id ?? 0)
  }

  listEventsAfter(
    afterEventId: number,
    options: { limit?: number; projectId?: string; taskId?: string } = {},
  ): BoardEventRecord[] {
    this.assertOpen()
    return queryEventsAfter(this.db, afterEventId, options)
  }

  // ── Private lookups ────────────────────────────────────────────────────────

  private getNodeInternal(id: string): HarnessNodeRecord | null {
    const row = this.db.prepare('SELECT * FROM harness_nodes WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    return row ? decodeNodeRow(row) : null
  }

  private getProjectInternal(id: string): ProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    return row ? decodeProjectRow(row) : null
  }

  private requireProjectInternal(id: string): ProjectRecord {
    const found = this.getProjectInternal(id)
    if (!found) throw new BoardDomainError('NOT_FOUND', `Project "${id}" not found`, 404)
    return found
  }

  private getTaskInternal(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    return row ? decodeTaskRow(row) : null
  }

  private requireTaskInternal(id: string): TaskRecord {
    const found = this.getTaskInternal(id)
    if (!found) throw new BoardDomainError('NOT_FOUND', `Task "${id}" not found`, 404)
    return found
  }

  private touchProjectInternal(projectId: string, ts: number): void {
    this.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?;').run(ts, projectId)
  }

  private touchTaskAndProjectInternal(taskId: string, projectId: string, ts: number): void {
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?;').run(ts, taskId)
    this.touchProjectInternal(projectId, ts)
  }
}
