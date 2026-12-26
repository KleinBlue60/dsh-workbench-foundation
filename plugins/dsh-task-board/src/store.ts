import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  CURRENT_SCHEMA_VERSION,
  ensureParentDir,
  initializeDatabase,
  resolveDefaultDbPath,
} from './schema.js'
import {
  appendMessageTx,
  completeRunTx,
  createProjectTx,
  pruneBoardEventsTx,
  queryEventsAfter,
  registerPreviewTx,
  registerRunTx,
  removeProjectTx,
  upsertNodeTx,
  type StoreAuxDeps,
} from './store-aux.js'
import {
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
  bumpSpecVersionTx,
  cancelTaskTx,
  claimTaskTx,
  createTaskTx,
  lockSpecTx,
  markStoppedOfflineTx,
  pauseTaskTx,
  reassignStoppedTaskTx,
  resumeTaskTx,
  transitionStageTx,
  type StoreTaskDeps,
} from './store-tasks.js'
import {
  BoardDomainError,
  type AppendMessageInput,
  type BoardEventRecord,
  type CompleteRunInput,
  type CompleteRunResult,
  type CreateProjectInput,
  type CreateTaskInput,
  type HarnessNodeRecord,
  type HealthMetricsSnapshot,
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

const HEALTH_METRICS_SQL =
  "SELECT (SELECT COUNT(*) FROM harness_nodes) AS nodes, (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM tasks) AS tasks, (SELECT COALESCE(MAX(event_id), 0) FROM board_events) AS latest_event_id, (SELECT COUNT(*) FROM pending_cleanups) AS pending_cleanups, (SELECT COUNT(*) FROM memory_outbox WHERE status = 'pending') AS outbox_pending, (SELECT COUNT(*) FROM memory_outbox WHERE status = 'failed') AS outbox_failed, (SELECT COUNT(*) FROM memory_outbox WHERE status = 'sent') AS outbox_sent;"

export class TaskBoardStore {
  readonly dbPath: string
  readonly journalMode: string
  readonly schemaVersion: number
  readonly lastMigrationBackupPath: string | null
  private readonly db: DatabaseSync
  private readonly nowFn: () => number
  private readonly stmts = new Map<string, StatementSync>()
  private readonly auxDeps: StoreAuxDeps
  private readonly taskDeps: StoreTaskDeps
  private onEvent?: (event: BoardEventRecord) => void
  private closed = false
  private healthCountsDirty = true
  private cachedHealth: HealthMetricsSnapshot | null = null

  constructor(options: TaskBoardStoreOptions = {}) {
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
      throw new TypeError('TaskBoardStore options must be an object')
    }
    this.dbPath = options.dbPath ?? resolveDefaultDbPath(options.dshHome)
    this.nowFn = options.now ?? (() => Date.now())
    this.onEvent = options.onEvent
    ensureParentDir(this.dbPath)
    this.db = new DatabaseSync(this.dbPath)
    let init: { journalMode: string; schemaVersion: number; backupPath: string | null }
    try {
      init = initializeDatabase(this.db, this.dbPath === ':memory:', this.dbPath)
    } catch (err) {
      try {
        this.db.close()
      } catch {
        // Ignore close failure after init error
      }
      throw err
    }
    this.journalMode = init.journalMode
    this.schemaVersion = init.schemaVersion || CURRENT_SCHEMA_VERSION
    this.lastMigrationBackupPath = init.backupPath
    this.auxDeps = {
      db: this.db,
      nowFn: this.nowFn,
      requireTask: (id) => this.requireTaskInternal(id),
      touchTaskAndProject: (taskId, projectId, ts) =>
        this.touchTaskAndProjectInternal(taskId, projectId, ts),
    }
    this.taskDeps = {
      db: this.db,
      stmt: (sql) => this.stmt(sql),
      nowFn: this.nowFn,
      requireProject: (id) => this.requireProjectInternal(id),
      requireTask: (id) => this.requireTaskInternal(id),
      touchProject: (projectId, ts) => this.touchProjectInternal(projectId, ts),
    }
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql)
    if (!cached) {
      cached = this.db.prepare(sql)
      this.stmts.set(sql, cached)
    }
    return cached
  }

  setEventListener(listener: ((event: BoardEventRecord) => void) | undefined): void {
    this.onEvent = listener
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.exec('PRAGMA optimize;')
    } catch {
      // Ignore optimize error during teardown
    }
    this.stmts.clear()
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
    const insertEventStmt = this.stmt(
      `INSERT INTO board_events (type, project_id, task_id, spec_version, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?);`,
    )
    const emit: StoreEmitFn = (ev: PendingEventInput) => {
      const createdAt = this.nowFn()
      const res = insertEventStmt.run(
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

    this.healthCountsDirty = true
    if (this.onEvent) {
      for (const ev of committedEvents) {
        this.onEvent(ev)
      }
    }
    return result
  }

  getHealthMetrics(): HealthMetricsSnapshot {
    this.assertOpen()
    if (!this.healthCountsDirty && this.cachedHealth) {
      return { ...this.cachedHealth, outbox: { ...this.cachedHealth.outbox } }
    }
    const row = this.stmt(HEALTH_METRICS_SQL).get() as Record<string, unknown> | undefined
    const snapshot: HealthMetricsSnapshot = {
      nodes: Number(row?.nodes ?? 0),
      projects: Number(row?.projects ?? 0),
      tasks: Number(row?.tasks ?? 0),
      latestEventId: Number(row?.latest_event_id ?? 0),
      pendingCleanups: Number(row?.pending_cleanups ?? 0),
      outbox: {
        pending: Number(row?.outbox_pending ?? 0),
        failed: Number(row?.outbox_failed ?? 0),
        sent: Number(row?.outbox_sent ?? 0),
      },
    }
    this.cachedHealth = snapshot
    this.healthCountsDirty = false
    return { ...snapshot, outbox: { ...snapshot.outbox } }
  }

  pruneBoardEvents(
    retentionMs = 30 * 24 * 60 * 60 * 1000,
    maxRows = 50_000,
  ): { deletedCount: number; minRetainedEventId: number } {
    return this.runTransaction(() => pruneBoardEventsTx(this.db, this.nowFn, retentionMs, maxRows))
  }

  getMinRetainedEventId(): number {
    this.assertOpen()
    const row = this.stmt('SELECT COALESCE(MIN(event_id), 0) AS min_id FROM board_events;').get() as
      | Record<string, unknown>
      | undefined
    return Number(row?.min_id ?? 0)
  }

  upsertNode(input: UpsertNodeInput): HarnessNodeRecord {
    return this.runTransaction((emit) => upsertNodeTx(this.db, this.nowFn, emit, input))
  }
  getNode(id: string): HarnessNodeRecord | null {
    this.assertOpen()
    return this.getNodeInternal(id)
  }
  listNodes(): HarnessNodeRecord[] {
    this.assertOpen()
    return (this.stmt('SELECT * FROM harness_nodes ORDER BY kind ASC, id ASC;').all() as Record<string, unknown>[]).map(decodeNodeRow)
  }

  createProject(input: CreateProjectInput): ProjectRecord {
    return this.runTransaction((emit) => createProjectTx(this.db, this.nowFn, emit, input))
  }
  getProject(id: string): ProjectRecord | null {
    this.assertOpen()
    return this.getProjectInternal(id)
  }
  listProjects(): ProjectRecord[] {
    this.assertOpen()
    return (this.stmt('SELECT * FROM projects ORDER BY updated_at DESC, id ASC;').all() as Record<string, unknown>[]).map(decodeProjectRow)
  }
  removeProject(
    projectId: string,
    options: { cascadeAction?: 'cancel_active' } = {},
  ): { project: ProjectRecord; cancelledTaskIds: string[] } {
    return this.runTransaction((emit) => removeProjectTx(this.db, this.nowFn, emit, projectId, options))
  }

  createTask(input: CreateTaskInput): TaskRecord {
    return this.runTransaction((emit) => createTaskTx(this.taskDeps, emit, input))
  }
  getTask(id: string): TaskRecord | null {
    this.assertOpen()
    return this.getTaskInternal(id)
  }
  listTasks(filter: { projectId?: string; stage?: TaskStage } = {}): TaskRecord[] {
    this.assertOpen()
    const rows =
      filter.projectId && filter.stage
        ? (this.stmt('SELECT * FROM tasks WHERE project_id = ? AND stage = ? ORDER BY updated_at DESC, id ASC;').all(filter.projectId, filter.stage) as Record<string, unknown>[])
        : filter.projectId
          ? (this.stmt('SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC, id ASC;').all(filter.projectId) as Record<string, unknown>[])
          : filter.stage
            ? (this.stmt('SELECT * FROM tasks WHERE stage = ? ORDER BY updated_at DESC, id ASC;').all(filter.stage) as Record<string, unknown>[])
            : (this.stmt('SELECT * FROM tasks ORDER BY updated_at DESC, id ASC;').all() as Record<string, unknown>[])
    return rows.map(decodeTaskRow)
  }
  lockSpec(input: {
    taskId: string
    specText: string
    acceptanceItems?: TaskAcceptanceItem[]
    autoQueue?: boolean
    expectedSpecVersion?: number
  }): { task: TaskRecord; outbox: MemoryOutboxRecord } {
    return this.runTransaction((emit) => lockSpecTx(this.taskDeps, emit, input))
  }
  bumpSpecVersion(input: {
    taskId: string
    reason: string
    newSpecText?: string
    returnToConfirm?: boolean
  }): { task: TaskRecord; fencedRunIds: string[] } {
    return this.runTransaction((emit) => bumpSpecVersionTx(this.taskDeps, emit, input))
  }
  claimTask(input: { taskId: string; nodeId: string; expectedSpecVersion: number }): TaskRecord {
    return this.runTransaction((emit) => claimTaskTx(this.taskDeps, emit, input))
  }
  transitionStage(input: {
    taskId: string
    toStage: TaskStage
    expectedSpecVersion?: number
    reason?: string
  }): TaskRecord {
    return this.runTransaction((emit) => transitionStageTx(this.taskDeps, emit, input))
  }
  pauseTask(taskId: string, reason?: string): TaskRecord {
    return this.runTransaction((emit) => pauseTaskTx(this.taskDeps, emit, taskId, reason))
  }
  resumeTask(taskId: string): TaskRecord {
    return this.runTransaction((emit) => resumeTaskTx(this.taskDeps, emit, taskId))
  }
  markStoppedOffline(taskId: string, nodeId: string, reason: string): TaskRecord {
    return this.runTransaction((emit) => markStoppedOfflineTx(this.taskDeps, emit, taskId, nodeId, reason))
  }
  reassignStoppedTask(taskId: string, newNodeId: string): TaskRecord {
    return this.runTransaction((emit) => reassignStoppedTaskTx(this.taskDeps, emit, taskId, newNodeId))
  }
  cancelTask(taskId: string, reason?: string): TaskRecord {
    return this.runTransaction((emit) => cancelTaskTx(this.taskDeps, emit, taskId, reason))
  }

  registerRun(input: RegisterRunInput): TaskRunRecord {
    return this.runTransaction((emit) => registerRunTx(this.auxDeps, emit, input))
  }
  completeRun(input: CompleteRunInput): CompleteRunResult {
    return this.runTransaction((emit) => completeRunTx(this.auxDeps, emit, input))
  }
  getRun(runId: string): TaskRunRecord | null {
    this.assertOpen()
    const row = this.stmt('SELECT * FROM task_runs WHERE id = ?;').get(runId) as Record<string, unknown> | undefined
    return row ? decodeRunRow(row) : null
  }
  listRuns(taskId: string): TaskRunRecord[] {
    this.assertOpen()
    return (this.stmt('SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at ASC, id ASC;').all(taskId) as Record<string, unknown>[]).map(decodeRunRow)
  }
  appendMessage(input: AppendMessageInput): TaskMessageRecord {
    return this.runTransaction((emit) => appendMessageTx(this.auxDeps, emit, input))
  }
  listMessages(taskId: string): TaskMessageRecord[] {
    this.assertOpen()
    return (this.stmt('SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC, id ASC;').all(taskId) as Record<string, unknown>[]).map(decodeMessageRow)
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
      ? (this.stmt('SELECT * FROM preview_registrations WHERE task_id = ? ORDER BY created_at DESC, id ASC;').all(taskId) as Record<string, unknown>[])
      : (this.stmt('SELECT * FROM preview_registrations ORDER BY created_at DESC, id ASC;').all() as Record<string, unknown>[])
    return rows.map(decodePreviewRow)
  }
  listPendingOutbox(limit = 50): MemoryOutboxRecord[] {
    this.assertOpen()
    return (this.stmt("SELECT * FROM memory_outbox WHERE status = 'pending' ORDER BY next_retry_at ASC, id ASC LIMIT ?;").all(Math.max(1, Math.min(limit, 500))) as Record<string, unknown>[]).map(decodeOutboxRow)
  }
  getLatestEventId(): number {
    this.assertOpen()
    return this.getHealthMetrics().latestEventId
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
    const row = this.stmt('SELECT * FROM harness_nodes WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    return row ? decodeNodeRow(row) : null
  }

  private getProjectInternal(id: string): ProjectRecord | null {
    const row = this.stmt('SELECT * FROM projects WHERE id = ?;').get(id) as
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
    const row = this.stmt('SELECT * FROM tasks WHERE id = ?;').get(id) as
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
    this.stmt('UPDATE projects SET updated_at = ? WHERE id = ?;').run(ts, projectId)
  }

  private touchTaskAndProjectInternal(taskId: string, projectId: string, ts: number): void {
    this.stmt('UPDATE tasks SET updated_at = ? WHERE id = ?;').run(ts, taskId)
    this.touchProjectInternal(projectId, ts)
  }
}
