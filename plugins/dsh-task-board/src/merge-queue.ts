import { acquireRepoMergeLock, normalizeRepoLockKey, releaseRepoMergeLock } from './preflight-merge.js'
import { assertValidGitRef } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import {
  BoardDomainError,
  type MergeQueueItem,
  type MergeQueueState,
} from './types.js'

function decodeMergeQueueRow(row: Record<string, unknown>): MergeQueueItem {
  return {
    id: Number(row.id),
    repoKey: String(row.repo_key),
    taskId: String(row.task_id),
    branchName: String(row.branch_name),
    baseBranch: String(row.base_branch),
    priority: Number(row.priority ?? 0),
    state: String(row.state) as MergeQueueState,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export interface EnqueueMergeInput {
  repoRoot: string
  taskId: string
  branchName: string
  baseBranch: string
  priority?: number
}

export function enqueueMerge(
  store: TaskBoardStore,
  input: EnqueueMergeInput,
): MergeQueueItem {
  const repoKey = normalizeRepoLockKey(input.repoRoot)
  const branchName = assertValidGitRef(input.branchName, 'branchName')
  const baseBranch = assertValidGitRef(input.baseBranch, 'baseBranch')
  const priority =
    typeof input.priority === 'number' && Number.isFinite(input.priority)
      ? Math.trunc(input.priority)
      : 0

  return store.writeControlTx((db, emit, now) => {
    const taskRow = db
      .prepare('SELECT id, project_id, spec_version FROM tasks WHERE id = ?;')
      .get(input.taskId) as Record<string, unknown> | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    }

    const existing = db
      .prepare('SELECT * FROM merge_queue WHERE task_id = ?;')
      .get(input.taskId) as Record<string, unknown> | undefined
    const ts = now()

    if (existing) {
      const prevState = String(existing.state)
      if (prevState === 'queued' || prevState === 'running') {
        throw new BoardDomainError(
          'CONFLICT',
          `Task "${input.taskId}" is already in merge queue (${prevState})`,
          409,
        )
      }
      db.prepare(
        `UPDATE merge_queue
         SET repo_key = ?, branch_name = ?, base_branch = ?, priority = ?,
             state = 'queued', last_error = NULL, updated_at = ?
         WHERE task_id = ?;`,
      ).run(repoKey, branchName, baseBranch, priority, ts, input.taskId)
    } else {
      db.prepare(
        `INSERT INTO merge_queue (
          repo_key, task_id, branch_name, base_branch, priority,
          state, attempts, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', 0, NULL, ?, ?);`,
      ).run(repoKey, input.taskId, branchName, baseBranch, priority, ts, ts)
    }

    const row = db
      .prepare('SELECT * FROM merge_queue WHERE task_id = ?;')
      .get(input.taskId) as Record<string, unknown>
    const item = decodeMergeQueueRow(row)
    emit({
      type: 'merge_queue.updated',
      projectId: String(taskRow.project_id),
      taskId: input.taskId,
      specVersion: Number(taskRow.spec_version),
      payload: { action: 'enqueued', item },
    })
    return item
  })
}

export function listMergeQueue(
  store: TaskBoardStore,
  filter: { repoRoot?: string; repoKey?: string; state?: MergeQueueState } = {},
): MergeQueueItem[] {
  const repoKey = filter.repoKey ?? (filter.repoRoot ? normalizeRepoLockKey(filter.repoRoot) : undefined)
  return store.readControl((db) => {
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (repoKey) {
      clauses.push('repo_key = ?')
      params.push(repoKey)
    }
    if (filter.state) {
      clauses.push('state = ?')
      params.push(filter.state)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db
      .prepare(`SELECT * FROM merge_queue ${where} ORDER BY priority DESC, id ASC;`)
      .all(...params) as Record<string, unknown>[]
    return rows.map(decodeMergeQueueRow)
  })
}

export function claimNextMerge(
  store: TaskBoardStore,
  repoRoot: string,
): MergeQueueItem | null {
  const repoKey = normalizeRepoLockKey(repoRoot)
  return store.writeControlTx((db, emit, now) => {
    const nextRow = db
      .prepare(
        `SELECT * FROM merge_queue
         WHERE repo_key = ? AND state = 'queued'
         ORDER BY priority DESC, id ASC
         LIMIT 1;`,
      )
      .get(repoKey) as Record<string, unknown> | undefined
    if (!nextRow) return null
    const id = Number(nextRow.id)
    const ts = now()
    const res = db
      .prepare(
        `UPDATE merge_queue
         SET state = 'running', attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND state = 'queued';`,
      )
      .run(ts, id)
    if (Number(res.changes ?? 0) !== 1) return null
    const claimedRow = db
      .prepare('SELECT * FROM merge_queue WHERE id = ?;')
      .get(id) as Record<string, unknown>
    const item = decodeMergeQueueRow(claimedRow)
    emit({
      type: 'merge_queue.updated',
      taskId: item.taskId,
      payload: { action: 'claimed', item },
    })
    return item
  })
}

export function completeMergeQueueItem(
  store: TaskBoardStore,
  id: number,
): MergeQueueItem {
  return store.writeControlTx((db, emit, now) => {
    const existing = db.prepare('SELECT * FROM merge_queue WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Merge queue item #${id} not found`, 404)
    }
    db.prepare(
      `UPDATE merge_queue SET state = 'merged', last_error = NULL, updated_at = ? WHERE id = ?;`,
    ).run(now(), id)
    const row = db.prepare('SELECT * FROM merge_queue WHERE id = ?;').get(id) as Record<
      string,
      unknown
    >
    const item = decodeMergeQueueRow(row)
    emit({
      type: 'merge_queue.updated',
      taskId: item.taskId,
      payload: { action: 'merged', item },
    })
    return item
  })
}

export function failMergeQueueItem(
  store: TaskBoardStore,
  id: number,
  error: string,
  options: { requeue?: boolean } = {},
): MergeQueueItem {
  const nextState: MergeQueueState = options.requeue ? 'queued' : 'failed'
  return store.writeControlTx((db, emit, now) => {
    const existing = db.prepare('SELECT * FROM merge_queue WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Merge queue item #${id} not found`, 404)
    }
    db.prepare(
      `UPDATE merge_queue SET state = ?, last_error = ?, updated_at = ? WHERE id = ?;`,
    ).run(nextState, error.slice(0, 1000), now(), id)
    const row = db.prepare('SELECT * FROM merge_queue WHERE id = ?;').get(id) as Record<
      string,
      unknown
    >
    const item = decodeMergeQueueRow(row)
    emit({
      type: 'merge_queue.updated',
      taskId: item.taskId,
      payload: { action: nextState, item },
    })
    return item
  })
}

export function cancelMergeQueueItem(
  store: TaskBoardStore,
  id: number,
): MergeQueueItem {
  return store.writeControlTx((db, emit, now) => {
    const existing = db.prepare('SELECT * FROM merge_queue WHERE id = ?;').get(id) as
      | Record<string, unknown>
      | undefined
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Merge queue item #${id} not found`, 404)
    }
    const curState = String(existing.state)
    if (curState === 'merged') {
      throw new BoardDomainError('CONFLICT', `Merge queue item #${id} is already merged`, 409)
    }
    db.prepare(`UPDATE merge_queue SET state = 'cancelled', updated_at = ? WHERE id = ?;`).run(
      now(),
      id,
    )
    const row = db.prepare('SELECT * FROM merge_queue WHERE id = ?;').get(id) as Record<
      string,
      unknown
    >
    const item = decodeMergeQueueRow(row)
    emit({
      type: 'merge_queue.updated',
      taskId: item.taskId,
      payload: { action: 'cancelled', item },
    })
    return item
  })
}

export interface DrainMergeQueueExecutorContext {
  heldMergeLockHolderId: string
}

export interface DrainMergeQueueResult {
  processed: number
  mergedTaskIds: string[]
  failedItems: Array<{ id: number; taskId: string; error: string }>
}

/**
 * Drains queued items for a repository strictly sequentially in priority-FIFO order
 * under the per-repo merge lease lock.
 */
export async function drainMergeQueue(
  store: TaskBoardStore,
  options: {
    repoRoot: string
    maxItems?: number
    executor: (
      item: MergeQueueItem,
      context: DrainMergeQueueExecutorContext,
    ) => Promise<{ ok: true } | { ok: false; error: string }>
  },
): Promise<DrainMergeQueueResult> {
  const maxItems = Math.max(1, Math.min(options.maxItems ?? 50, 500))
  const mergedTaskIds: string[] = []
  const failedItems: Array<{ id: number; taskId: string; error: string }> = []
  let processed = 0

  const lock = acquireRepoMergeLock(store, options.repoRoot, '__merge_queue_drain__')
  try {
    while (processed < maxItems) {
      const next = claimNextMerge(store, options.repoRoot)
      if (!next) break
      processed += 1
      try {
        const res = await options.executor(next, { heldMergeLockHolderId: lock.holderId })
        if (res.ok) {
          completeMergeQueueItem(store, next.id)
          mergedTaskIds.push(next.taskId)
        } else {
          failMergeQueueItem(store, next.id, res.error)
          failedItems.push({ id: next.id, taskId: next.taskId, error: res.error })
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        failMergeQueueItem(store, next.id, msg)
        failedItems.push({ id: next.id, taskId: next.taskId, error: msg })
      }
    }
  } finally {
    releaseRepoMergeLock(store, options.repoRoot, lock.holderId)
  }

  return { processed, mergedTaskIds, failedItems }
}
