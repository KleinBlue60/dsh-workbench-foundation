import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import type { TaskBoardStore } from './store.js'
import {
  BoardDomainError,
  type ResolvedMessageAttachment,
  type TaskAttachmentRecord,
  type TaskAttachmentState,
} from './types.js'
import { assertInsideRoot, detachNtfsJunctions, sanitizePathSegment } from './worktree-manager.js'

export const MAX_ATTACHMENTS_PER_TASK = 20
export const MAX_ATTACHMENT_TOTAL_BYTES_PER_TASK = 50 * 1024 * 1024 // 50 MiB
export const DEFAULT_STAGED_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

export function resolveAttachmentsRoot(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'attachments')
}

export function resolveTaskAttachmentsDir(taskId: string, dshHome?: string): string {
  const root = resolveAttachmentsRoot(dshHome)
  const safeTask = sanitizePathSegment(taskId, 'taskId')
  return assertInsideRoot(resolve(root, safeTask), root, 'taskAttachmentsDir')
}

export function ensureTaskAttachmentsDir(taskId: string, dshHome?: string): string {
  const root = resolveAttachmentsRoot(dshHome)
  mkdirSync(root, { recursive: true })
  const dir = resolveTaskAttachmentsDir(taskId, dshHome)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function resolveAttachmentDiskPath(storedRelPath: string, dshHome?: string): string {
  const cleaned = storedRelPath.trim().replace(/\\/g, '/')
  if (
    !cleaned ||
    cleaned.startsWith('/') ||
    cleaned.includes('\x00') ||
    cleaned.includes(':') ||
    cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'Attachment relative path escapes attachments root',
      403,
    )
  }
  const root = resolveAttachmentsRoot(dshHome)
  const segments = cleaned.split('/')
  return assertInsideRoot(resolve(root, ...segments), root, 'attachmentDiskPath')
}

export function buildAttachmentRelPath(taskId: string, fileName: string): string {
  const safeTask = sanitizePathSegment(taskId, 'taskId')
  const safeFile = sanitizePathSegment(fileName, 'attachmentFile')
  return posix.join(safeTask, safeFile)
}

export function decodeAttachmentRow(row: Record<string, unknown>): TaskAttachmentRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    messageId: row.message_id == null ? null : String(row.message_id),
    originalName: String(row.original_name),
    storedRelPath: String(row.stored_rel_path),
    thumbRelPath: row.thumb_rel_path == null ? null : String(row.thumb_rel_path),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    sha256: String(row.sha256),
    state: String(row.state) as TaskAttachmentState,
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
  }
}

export interface InsertAttachmentInput {
  id?: string
  taskId: string
  messageId?: string | null
  originalName: string
  storedRelPath: string
  thumbRelPath?: string | null
  mimeType: string
  sizeBytes: number
  width?: number | null
  height?: number | null
  sha256: string
  stagedTtlMs?: number
  maxFilesPerTask?: number
  maxTotalBytesPerTask?: number
}

/**
 * Atomically checks per-task quota (<= 20 files & <= 50 MiB) inside `BEGIN IMMEDIATE`
 * and inserts a new `task_attachments` record.
 */
export function reserveAndInsertAttachment(
  store: TaskBoardStore,
  input: InsertAttachmentInput,
): TaskAttachmentRecord {
  const maxFiles = input.maxFilesPerTask ?? MAX_ATTACHMENTS_PER_TASK
  const maxTotalBytes = input.maxTotalBytesPerTask ?? MAX_ATTACHMENT_TOTAL_BYTES_PER_TASK
  const stagedTtlMs = input.stagedTtlMs ?? DEFAULT_STAGED_ATTACHMENT_TTL_MS
  const id = input.id?.trim() || `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`

  return store.writeControlTx((db, emit, now) => {
    const taskRow = db
      .prepare('SELECT id, project_id, stage, spec_version FROM tasks WHERE id = ?;')
      .get(input.taskId) as Record<string, unknown> | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    }
    const stage = String(taskRow.stage)
    if (stage === 'cancelled') {
      throw new BoardDomainError(
        'CONFLICT',
        `Cannot attach files to cancelled task "${input.taskId}"`,
        409,
      )
    }

    const quotaRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM task_attachments
         WHERE task_id = ? AND state IN ('staged', 'linked');`,
      )
      .get(input.taskId) as Record<string, unknown> | undefined
    const currentCount = Number(quotaRow?.cnt ?? 0)
    const currentBytes = Number(quotaRow?.total_bytes ?? 0)

    if (currentCount + 1 > maxFiles || currentBytes + input.sizeBytes > maxTotalBytes) {
      throw new BoardDomainError(
        'ATTACHMENT_QUOTA_EXCEEDED',
        `Task "${input.taskId}" attachment quota exceeded (${currentCount}/${maxFiles} files, ${currentBytes + input.sizeBytes}/${maxTotalBytes} B)`,
        507,
        {
          taskId: input.taskId,
          currentCount,
          currentBytes,
          requestedBytes: input.sizeBytes,
          maxFiles,
          maxTotalBytes,
        },
      )
    }

    const ts = now()
    const state: TaskAttachmentState = input.messageId ? 'linked' : 'staged'
    const expiresAt = state === 'staged' ? ts + stagedTtlMs : null

    db.prepare(
      `INSERT INTO task_attachments (
        id, task_id, message_id, original_name, stored_rel_path, thumb_rel_path,
        mime_type, size_bytes, width, height, sha256, state, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    ).run(
      id,
      input.taskId,
      input.messageId ?? null,
      input.originalName,
      input.storedRelPath,
      input.thumbRelPath ?? null,
      input.mimeType,
      input.sizeBytes,
      input.width ?? null,
      input.height ?? null,
      input.sha256,
      state,
      ts,
      expiresAt,
    )

    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?;').run(ts, input.taskId)
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?;').run(ts, String(taskRow.project_id))

    const inserted = db
      .prepare('SELECT * FROM task_attachments WHERE id = ?;')
      .get(id) as Record<string, unknown>
    const record = decodeAttachmentRow(inserted)
    emit({
      type: 'task.attachment_added',
      projectId: String(taskRow.project_id),
      taskId: input.taskId,
      specVersion: Number(taskRow.spec_version),
      payload: { attachment: record },
    })
    return record
  })
}

export function getTaskAttachment(
  store: TaskBoardStore,
  taskId: string,
  attachmentId: string,
  options: { includeDeleted?: boolean } = {},
): TaskAttachmentRecord | null {
  return store.readControl((db) => {
    const row = db
      .prepare('SELECT * FROM task_attachments WHERE id = ? AND task_id = ?;')
      .get(attachmentId, taskId) as Record<string, unknown> | undefined
    if (!row) return null
    const decoded = decodeAttachmentRow(row)
    if (!options.includeDeleted && decoded.state === 'deleted') return null
    return decoded
  })
}

export function listTaskAttachments(
  store: TaskBoardStore,
  taskId: string,
  options: { includeDeleted?: boolean } = {},
): TaskAttachmentRecord[] {
  return store.readControl((db) => {
    const sql = options.includeDeleted
      ? 'SELECT * FROM task_attachments WHERE task_id = ? ORDER BY created_at ASC, id ASC;'
      : "SELECT * FROM task_attachments WHERE task_id = ? AND state IN ('staged', 'linked') ORDER BY created_at ASC, id ASC;"
    const rows = db.prepare(sql).all(taskId) as Record<string, unknown>[]
    return rows.map(decodeAttachmentRow)
  })
}

/**
 * Transitions matching `staged` attachment IDs referenced by a newly posted message to `linked`
 * (clearing `expires_at` so they are retained with task history).
 */
export function linkAttachmentsToMessage(
  store: TaskBoardStore,
  taskId: string,
  messageId: string,
  attachmentRefs: readonly string[],
): number {
  if (!attachmentRefs.length) return 0
  return store.writeControlTx((db) => {
    let linked = 0
    const stmt = db.prepare(
      `UPDATE task_attachments
       SET state = 'linked', message_id = ?, expires_at = NULL
       WHERE id = ? AND task_id = ? AND state = 'staged';`,
    )
    for (const ref of attachmentRefs) {
      const clean = ref.trim()
      if (!clean) continue
      const res = stmt.run(messageId, clean, taskId)
      linked += Number(res.changes ?? 0)
    }
    return linked
  })
}

/**
 * Dual-read backward compatibility for `task_messages.attachments_json`:
 * resolves stored `task_attachments` IDs to full records while preserving legacy raw filename strings.
 */
export function resolveMessageAttachments(
  store: TaskBoardStore,
  taskId: string,
  rawAttachments: readonly string[],
): ResolvedMessageAttachment[] {
  if (!rawAttachments.length) return []
  const byId = new Map<string, TaskAttachmentRecord>()
  for (const att of listTaskAttachments(store, taskId)) {
    byId.set(att.id, att)
  }
  return rawAttachments.map((entry) => {
    const found = byId.get(entry)
    return found ? { kind: 'attachment', id: found.id, attachment: found } : { kind: 'legacy', name: entry }
  })
}

function safeUnlinkAttachmentFiles(
  record: Pick<TaskAttachmentRecord, 'storedRelPath' | 'thumbRelPath'>,
  dshHome?: string,
): void {
  const rels = [record.storedRelPath, record.thumbRelPath].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  )
  for (const rel of new Set(rels)) {
    try {
      const abs = resolveAttachmentDiskPath(rel, dshHome)
      if (existsSync(abs)) unlinkSync(abs)
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Deletes a single `staged` attachment before it is linked to a message.
 * Refuses to delete attachments belonging to `done` tasks or already `linked` messages.
 */
export function deleteStagedAttachment(
  store: TaskBoardStore,
  taskId: string,
  attachmentId: string,
  dshHome?: string,
): TaskAttachmentRecord {
  const deleted = store.writeControlTx((db, emit) => {
    const taskRow = db
      .prepare('SELECT id, project_id, stage, spec_version FROM tasks WHERE id = ?;')
      .get(taskId) as Record<string, unknown> | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${taskId}" not found`, 404)
    }
    if (String(taskRow.stage) === 'done') {
      throw new BoardDomainError('CONFLICT', 'Cannot delete attachments on completed task history', 409)
    }
    const row = db
      .prepare('SELECT * FROM task_attachments WHERE id = ? AND task_id = ?;')
      .get(attachmentId, taskId) as Record<string, unknown> | undefined
    if (!row) {
      throw new BoardDomainError('ATTACHMENT_NOT_FOUND', `Attachment "${attachmentId}" not found`, 404)
    }
    const existing = decodeAttachmentRow(row)
    if (existing.state === 'deleted') {
      throw new BoardDomainError('ATTACHMENT_NOT_FOUND', `Attachment "${attachmentId}" not found`, 404)
    }
    if (existing.state !== 'staged') {
      throw new BoardDomainError('CONFLICT', 'Only staged attachments can be deleted directly', 409)
    }
    db.prepare("UPDATE task_attachments SET state = 'deleted', expires_at = NULL WHERE id = ?;").run(
      existing.id,
    )
    const updated: TaskAttachmentRecord = { ...existing, state: 'deleted', expiresAt: null }
    emit({
      type: 'task.attachment_deleted',
      projectId: String(taskRow.project_id),
      taskId,
      specVersion: Number(taskRow.spec_version),
      payload: { attachmentId: existing.id, reason: 'staged_removed' },
    })
    return updated
  })

  safeUnlinkAttachmentFiles(deleted, dshHome)
  return deleted
}

/**
 * Cleans up attachment files and marks rows deleted ONLY when `task.stage === 'cancelled'`.
 * NEVER deletes completed (`done`) or active task history.
 */
export function cleanupCancelledTaskAttachments(
  store: TaskBoardStore,
  taskId: string,
  dshHome?: string,
): { skipped: boolean; deletedCount: number; detachedJunctions: string[] } {
  const { skipped, records } = store.writeControlTx((db, emit) => {
    const taskRow = db
      .prepare('SELECT id, project_id, stage, spec_version FROM tasks WHERE id = ?;')
      .get(taskId) as Record<string, unknown> | undefined
    if (!taskRow || String(taskRow.stage) !== 'cancelled') {
      return { skipped: true, records: [] as TaskAttachmentRecord[] }
    }
    const rows = db
      .prepare("SELECT * FROM task_attachments WHERE task_id = ? AND state != 'deleted';")
      .all(taskId) as Record<string, unknown>[]
    const decoded = rows.map(decodeAttachmentRow)
    if (decoded.length > 0) {
      db.prepare("UPDATE task_attachments SET state = 'deleted', expires_at = NULL WHERE task_id = ?;").run(
        taskId,
      )
      emit({
        type: 'task.attachment_deleted',
        projectId: String(taskRow.project_id),
        taskId,
        specVersion: Number(taskRow.spec_version),
        payload: { count: decoded.length, reason: 'task_cancelled' },
      })
    }
    return { skipped: false, records: decoded }
  })

  if (skipped) {
    return { skipped: true, deletedCount: 0, detachedJunctions: [] }
  }

  let detachedJunctions: string[] = []
  try {
    const root = resolveAttachmentsRoot(dshHome)
    const taskDir = resolveTaskAttachmentsDir(taskId, dshHome)
    if (existsSync(taskDir)) {
      detachedJunctions = detachNtfsJunctions(taskDir, root)
      rmSync(taskDir, { recursive: true, force: true })
    }
  } catch {
    for (const rec of records) safeUnlinkAttachmentFiles(rec, dshHome)
  }

  return { skipped: false, deletedCount: records.length, detachedJunctions }
}

/**
 * Reclaims orphaned `staged` attachment rows past their 24h `expires_at` TTL.
 * Never touches `linked` attachments or completed task history.
 */
export function cleanupExpiredStagedAttachments(
  store: TaskBoardStore,
  options: { dshHome?: string; nowMs?: number; limit?: number } = {},
): { deletedIds: string[] } {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000))
  const expired = store.writeControlTx((db, emit, now) => {
    const cutoff = options.nowMs ?? now()
    const rows = db
      .prepare(
        `SELECT a.*, t.project_id, t.spec_version, t.stage
         FROM task_attachments a
         INNER JOIN tasks t ON t.id = a.task_id
         WHERE a.state = 'staged' AND a.expires_at IS NOT NULL AND a.expires_at <= ?
           AND t.stage != 'done'
         ORDER BY a.expires_at ASC
         LIMIT ?;`,
      )
      .all(cutoff, limit) as Record<string, unknown>[]
    const records: TaskAttachmentRecord[] = []
    const markDel = db.prepare(
      "UPDATE task_attachments SET state = 'deleted', expires_at = NULL WHERE id = ? AND state = 'staged';",
    )
    for (const row of rows) {
      const rec = decodeAttachmentRow(row)
      const res = markDel.run(rec.id)
      if (Number(res.changes ?? 0) === 1) {
        records.push(rec)
        emit({
          type: 'task.attachment_deleted',
          projectId: String(row.project_id),
          taskId: rec.taskId,
          specVersion: Number(row.spec_version),
          payload: { attachmentId: rec.id, reason: 'staged_expired' },
        })
      }
    }
    return records
  })

  for (const rec of expired) {
    safeUnlinkAttachmentFiles(rec, options.dshHome)
  }
  return { deletedIds: expired.map((r) => r.id) }
}
