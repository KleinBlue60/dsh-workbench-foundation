import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { evaluateCircuitBreaker } from './mechanical-gate.js'
import { redactPayload } from './memory-outbox-worker.js'
import {
  allowedPathsOverlap,
  assertSubstepAllowedForProject,
  normalizeRepoRelPath,
} from './project-binder.js'
import { assertSubstepWriteAllowed } from './state-machine.js'
import type { TaskBoardStore } from './store.js'
import {
  assertNonEmptyString,
  decodeOutboxRow,
  decodeProjectRow,
  decodeSubstepRow,
  decodeTaskRow,
} from './store-decoders.js'
import {
  BoardDomainError,
  type CircuitBreakerEvaluation,
  type CreateSubstepInput,
  type MemoryOutboxRecord,
  type TaskRecord,
  type TaskSubstepRecord,
  type TaskSubstepStatus,
} from './types.js'

function loadSubstepDepsMap(db: DatabaseSync, taskId: string): Map<string, string[]> {
  const rows = db
    .prepare(
      `SELECT d.substep_id, d.depends_on_substep_id
       FROM task_substep_deps d
       INNER JOIN task_substeps s ON s.id = d.substep_id
       WHERE s.task_id = ?
       ORDER BY d.depends_on_substep_id ASC;`,
    )
    .all(taskId) as Record<string, unknown>[]
  const map = new Map<string, string[]>()
  for (const r of rows) {
    const subId = String(r.substep_id)
    const depId = String(r.depends_on_substep_id)
    const list = map.get(subId) ?? []
    list.push(depId)
    map.set(subId, list)
  }
  return map
}

function assertNoSubstepCycle(
  existingEdges: Map<string, string[]>,
  substepId: string,
  newDeps: readonly string[],
): void {
  const adj = new Map<string, string[]>()
  for (const [k, v] of existingEdges) {
    adj.set(k, [...v])
  }
  const cur = new Set(adj.get(substepId) ?? [])
  for (const d of newDeps) cur.add(d)
  adj.set(substepId, Array.from(cur))

  // DFS 3-color cycle detection across the task's dependency DAG
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  const stack: string[] = []

  const dfs = (node: string): void => {
    color.set(node, GRAY)
    stack.push(node)
    for (const next of adj.get(node) ?? []) {
      const c = color.get(next) ?? WHITE
      if (c === GRAY) {
        const cycleStart = stack.indexOf(next)
        const cycle = [...stack.slice(Math.max(0, cycleStart)), next]
        throw new BoardDomainError(
          'SUBSTEP_CYCLE_DETECTED',
          `Substep dependency cycle detected: ${cycle.join(' -> ')}`,
          409,
          { cycle },
        )
      }
      if (c === WHITE) dfs(next)
    }
    stack.pop()
    color.set(node, BLACK)
  }

  for (const node of adj.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) dfs(node)
  }
}

export function createSubstep(store: TaskBoardStore, input: CreateSubstepInput): TaskSubstepRecord {
  const taskId = assertNonEmptyString(input.taskId, 'substep.taskId')
  const title = assertNonEmptyString(input.title, 'substep.title')
  const id = input.id?.trim() || `sub_${randomUUID().slice(0, 8)}`
  const allowedPaths = (input.allowedPaths ?? []).map(normalizeRepoRelPath).filter(Boolean)
  const dependsOn = Array.from(
    new Set((input.dependsOnSubstepIds ?? []).map((d) => String(d).trim()).filter(Boolean)),
  )

  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(taskId) as
      | Record<string, unknown>
      | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${taskId}" not found`, 404)
    }
    const task = decodeTaskRow(taskRow)

    const projRow = db.prepare('SELECT * FROM projects WHERE id = ?;').get(task.projectId) as
      | Record<string, unknown>
      | undefined
    if (!projRow) {
      throw new BoardDomainError('NOT_FOUND', `Project "${task.projectId}" not found`, 404)
    }
    const project = decodeProjectRow(projRow)

    // Hard rule: non-Git directories cannot spawn parallel write_code substeps
    assertSubstepAllowedForProject(project, input.mode, input.kind)
    // Hard rule: write_code substeps require locked spec (specVersion >= 1)
    assertSubstepWriteAllowed(task, input.kind)

    if (dependsOn.length > 0) {
      if (dependsOn.includes(id)) {
        throw new BoardDomainError(
          'SUBSTEP_CYCLE_DETECTED',
          `Substep "${id}" cannot depend on itself`,
          409,
          { cycle: [id, id] },
        )
      }
      for (const depId of dependsOn) {
        const depRow = db
          .prepare('SELECT id FROM task_substeps WHERE id = ? AND task_id = ?;')
          .get(depId, taskId) as Record<string, unknown> | undefined
        if (!depRow) {
          throw new BoardDomainError(
            'NOT_FOUND',
            `Dependency substep "${depId}" not found on task "${taskId}"`,
            404,
          )
        }
      }
      const depsMap = loadSubstepDepsMap(db, taskId)
      assertNoSubstepCycle(depsMap, id, dependsOn)
    }

    if (input.mode === 'parallel' && input.kind === 'write_code') {
      if (allowedPaths.length === 0) {
        throw new BoardDomainError(
          'INVALID_INPUT',
          'Parallel write_code substep must declare non-empty allowedPaths[]',
          400,
        )
      }
      const siblingRows = db
        .prepare(
          `SELECT * FROM task_substeps
           WHERE task_id = ? AND mode = 'parallel' AND kind = 'write_code'
             AND status NOT IN ('integrated', 'failed');`,
        )
        .all(taskId) as Record<string, unknown>[]
      for (const row of siblingRows) {
        const sibling = decodeSubstepRow(row)
        if (allowedPathsOverlap(allowedPaths, sibling.allowedPaths)) {
          throw new BoardDomainError(
            'SUBSTEP_PATH_CONFLICT',
            `Parallel substep "${title}" allowedPaths overlap with active sibling "${sibling.title}" (${sibling.id})`,
            409,
            {
              taskId,
              siblingId: sibling.id,
              requestedPaths: allowedPaths,
              siblingPaths: sibling.allowedPaths,
            },
          )
        }
      }
    }

    const ts = now()
    db.prepare(
      `INSERT INTO task_substeps (
        id, task_id, parent_substep_id, title, mode, kind,
        allowed_paths_json, status, worktree_path, branch_name, base_head_sha,
        verified_at_head_sha, stale, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, 0, ?, ?);`,
    ).run(
      id,
      taskId,
      input.parentSubstepId ?? null,
      title,
      input.mode,
      input.kind,
      JSON.stringify(allowedPaths),
      input.worktreePath ?? null,
      input.branchName ?? null,
      input.baseHeadSha ?? null,
      ts,
      ts,
    )
    if (dependsOn.length > 0) {
      const insertDep = db.prepare(
        'INSERT INTO task_substep_deps (substep_id, depends_on_substep_id) VALUES (?, ?);',
      )
      for (const depId of dependsOn) {
        insertDep.run(id, depId)
      }
    }
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?;').run(ts, taskId)
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?;').run(ts, task.projectId)

    const createdRow = db.prepare('SELECT * FROM task_substeps WHERE id = ?;').get(id) as Record<
      string,
      unknown
    >
    const created: TaskSubstepRecord = {
      ...decodeSubstepRow(createdRow),
      dependsOnSubstepIds: dependsOn,
    }
    emit({
      type: 'task.substep_created',
      projectId: task.projectId,
      taskId,
      specVersion: task.specVersion,
      payload: { substep: created },
    })
    return created
  })
}

export function addSubstepDependency(
  store: TaskBoardStore,
  substepId: string,
  dependsOnSubstepId: string,
): TaskSubstepRecord {
  const cleanSub = assertNonEmptyString(substepId, 'substepId')
  const cleanDep = assertNonEmptyString(dependsOnSubstepId, 'dependsOnSubstepId')
  return store.writeControlTx((db, _emit, now) => {
    const subRow = db.prepare('SELECT * FROM task_substeps WHERE id = ?;').get(cleanSub) as
      | Record<string, unknown>
      | undefined
    if (!subRow) {
      throw new BoardDomainError('NOT_FOUND', `Substep "${cleanSub}" not found`, 404)
    }
    const sub = decodeSubstepRow(subRow)
    const depRow = db
      .prepare('SELECT id FROM task_substeps WHERE id = ? AND task_id = ?;')
      .get(cleanDep, sub.taskId) as Record<string, unknown> | undefined
    if (!depRow) {
      throw new BoardDomainError(
        'NOT_FOUND',
        `Dependency substep "${cleanDep}" not found on task "${sub.taskId}"`,
        404,
      )
    }
    const depsMap = loadSubstepDepsMap(db, sub.taskId)
    assertNoSubstepCycle(depsMap, cleanSub, [cleanDep])
    db.prepare(
      'INSERT OR IGNORE INTO task_substep_deps (substep_id, depends_on_substep_id) VALUES (?, ?);',
    ).run(cleanSub, cleanDep)
    db.prepare('UPDATE task_substeps SET updated_at = ? WHERE id = ?;').run(now(), cleanSub)
    const updatedMap = loadSubstepDepsMap(db, sub.taskId)
    return {
      ...sub,
      dependsOnSubstepIds: updatedMap.get(cleanSub) ?? [],
    }
  })
}

export function listSubsteps(store: TaskBoardStore, taskId: string): TaskSubstepRecord[] {
  return store.readControl((db) => {
    const rows = db
      .prepare('SELECT * FROM task_substeps WHERE task_id = ? ORDER BY created_at ASC, id ASC;')
      .all(taskId) as Record<string, unknown>[]
    const depsMap = loadSubstepDepsMap(db, taskId)
    return rows.map((row) => {
      const decoded = decodeSubstepRow(row)
      return {
        ...decoded,
        dependsOnSubstepIds: depsMap.get(decoded.id) ?? [],
      }
    })
  })
}

export function updateSubstepStatus(
  store: TaskBoardStore,
  substepId: string,
  status: TaskSubstepStatus,
  verifiedAtHeadSha?: string | null,
): TaskSubstepRecord {
  return store.writeControlTx((db, _emit, now) => {
    const existing = db.prepare('SELECT * FROM task_substeps WHERE id = ?;').get(substepId) as
      | Record<string, unknown>
      | undefined
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Substep "${substepId}" not found`, 404)
    }
    const sub = decodeSubstepRow(existing)
    if (status === 'running' || status === 'passed') {
      const depRows = db
        .prepare(
          `SELECT s.id, s.status, s.stale
           FROM task_substep_deps d
           INNER JOIN task_substeps s ON s.id = d.depends_on_substep_id
           WHERE d.substep_id = ?;`,
        )
        .all(substepId) as Record<string, unknown>[]
      const unsatisfied = depRows.filter((r) => {
        const st = String(r.status)
        return Number(r.stale) === 1 || (st !== 'passed' && st !== 'integrated')
      })
      if (unsatisfied.length > 0) {
        throw new BoardDomainError(
          'CONFLICT',
          `Substep "${substepId}" has unsatisfied upstream dependencies: ${unsatisfied.map((u) => String(u.id)).join(', ')}`,
          409,
          { unsatisfiedDependencyIds: unsatisfied.map((u) => String(u.id)) },
        )
      }
    }
    const ts = now()
    db.prepare(
      `UPDATE task_substeps
       SET status = ?, verified_at_head_sha = COALESCE(?, verified_at_head_sha),
           stale = CASE WHEN ? = 'passed' THEN 0 ELSE stale END,
           updated_at = ?
       WHERE id = ?;`,
    ).run(status, verifiedAtHeadSha ?? null, status, ts, substepId)
    const row = db.prepare('SELECT * FROM task_substeps WHERE id = ?;').get(substepId) as Record<
      string,
      unknown
    >
    const depsMap = loadSubstepDepsMap(db, sub.taskId)
    return {
      ...decodeSubstepRow(row),
      dependsOnSubstepIds: depsMap.get(substepId) ?? [],
    }
  })
}

/**
 * Marks a substep as integrated into the parent worktree and automatically invalidates
 * all sibling parallel substeps' local green checks (`stale = true`) so they must rebase & re-verify.
 */
export function markSubstepIntegrated(
  store: TaskBoardStore,
  substepId: string,
  integratedHeadSha?: string | null,
): { integrated: TaskSubstepRecord; staledSubstepIds: string[] } {
  return store.writeControlTx((db, emit, now) => {
    const row = db.prepare('SELECT * FROM task_substeps WHERE id = ?;').get(substepId) as
      | Record<string, unknown>
      | undefined
    if (!row) {
      throw new BoardDomainError('NOT_FOUND', `Substep "${substepId}" not found`, 404)
    }
    const target = decodeSubstepRow(row)
    const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(target.taskId) as Record<
      string,
      unknown
    >
    const task = decodeTaskRow(taskRow)
    const ts = now()

    db.prepare(
      `UPDATE task_substeps
       SET status = 'integrated', stale = 0,
           verified_at_head_sha = COALESCE(?, verified_at_head_sha),
           updated_at = ?
       WHERE id = ?;`,
    ).run(integratedHeadSha ?? null, ts, substepId)

    const siblings = db
      .prepare(
        `SELECT * FROM task_substeps
         WHERE task_id = ? AND id != ? AND mode = 'parallel'
           AND status IN ('pending', 'running', 'passed');`,
      )
      .all(target.taskId, substepId) as Record<string, unknown>[]

    const staledSubstepIds: string[] = []
    for (const sibRow of siblings) {
      const sib = decodeSubstepRow(sibRow)
      const nextStatus: TaskSubstepStatus = sib.status === 'passed' ? 'stale' : sib.status
      db.prepare(
        'UPDATE task_substeps SET stale = 1, status = ?, updated_at = ? WHERE id = ?;',
      ).run(nextStatus, ts, sib.id)
      staledSubstepIds.push(sib.id)
      emit({
        type: 'task.substep_stale',
        projectId: task.projectId,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          substepId: sib.id,
          invalidatedBySubstepId: substepId,
          previousStatus: sib.status,
        },
      })
    }

    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?;').run(ts, task.id)
    const integratedRow = db.prepare('SELECT * FROM task_substeps WHERE id = ?;').get(substepId) as Record<
      string,
      unknown
    >
    const integrated = decodeSubstepRow(integratedRow)
    emit({
      type: 'task.substep_integrated',
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: { substepId, staledSubstepIds, integratedHeadSha: integratedHeadSha ?? null },
    })
    return { integrated, staledSubstepIds }
  })
}

export function recordTaskFailureAttempt(
  store: TaskBoardStore,
  input: {
    taskId: string
    rawFailureLog: string
    diffHash?: string | null
    previousDiffHash?: string | null
    maxSameRootCause?: number
    maxTotalRework?: number
  },
): { task: TaskRecord; evaluation: CircuitBreakerEvaluation } {
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(input.taskId) as
      | Record<string, unknown>
      | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    }
    const task = decodeTaskRow(taskRow)
    const evaluation = evaluateCircuitBreaker(
      {
        reworkCount: task.reworkCount,
        sameRootCauseStreak: task.sameRootCauseStreak,
        lastFailureFingerprint: task.lastFailureFingerprint,
        fingerprintHistory: task.fingerprintHistory,
        lastDiffHash: input.previousDiffHash ?? null,
      },
      {
        rawFailureLog: input.rawFailureLog,
        diffHash: input.diffHash,
        maxSameRootCause: input.maxSameRootCause,
        maxTotalRework: input.maxTotalRework,
      },
    )

    const ts = now()
    db.prepare(
      `UPDATE tasks
       SET rework_count = ?, same_root_cause_streak = ?,
           last_failure_fingerprint = ?, fingerprint_history_json = ?,
           circuit_breaker_reason = ?, updated_at = ?
       WHERE id = ?;`,
    ).run(
      evaluation.reworkCount,
      evaluation.sameRootCauseStreak,
      evaluation.fingerprint,
      JSON.stringify(evaluation.fingerprintHistory),
      evaluation.tripped ? evaluation.reason : null,
      ts,
      task.id,
    )
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?;').run(ts, task.projectId)

    const updatedRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(task.id) as Record<
      string,
      unknown
    >
    const updated = decodeTaskRow(updatedRow)

    if (evaluation.tripped) {
      emit({
        type: 'task.circuit_breaker_tripped',
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: {
          reason: evaluation.reason,
          fingerprint: evaluation.fingerprint,
          reworkCount: evaluation.reworkCount,
          sameRootCauseStreak: evaluation.sameRootCauseStreak,
        },
      })
    }
    return { task: updated, evaluation }
  })
}

export function resetTaskCircuitBreaker(store: TaskBoardStore, taskId: string): TaskRecord {
  return store.writeControlTx((db, _emit, now) => {
    const existing = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(taskId) as
      | Record<string, unknown>
      | undefined
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Task "${taskId}" not found`, 404)
    }
    const ts = now()
    db.prepare(
      `UPDATE tasks
       SET same_root_cause_streak = 0, last_failure_fingerprint = NULL,
           fingerprint_history_json = '[]', circuit_breaker_reason = NULL, updated_at = ?
       WHERE id = ?;`,
    ).run(ts, taskId)
    const updated = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(taskId) as Record<
      string,
      unknown
    >
    return decodeTaskRow(updated)
  })
}

/**
 * Enqueues a redacted full-process `final_archive` record into `memory_outbox`
 * for terminal (`done` / `cancelled`) tasks without blocking on NAS/`memd` reachability.
 */
export function enqueueFinalArchive(store: TaskBoardStore, taskId: string): MemoryOutboxRecord {
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(taskId) as
      | Record<string, unknown>
      | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${taskId}" not found`, 404)
    }
    const task = decodeTaskRow(taskRow)
    const messages = db
      .prepare('SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC;')
      .all(taskId) as Record<string, unknown>[]
    const runs = db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at ASC;')
      .all(taskId) as Record<string, unknown>[]
    const substeps = db
      .prepare('SELECT * FROM task_substeps WHERE task_id = ? ORDER BY created_at ASC;')
      .all(taskId) as Record<string, unknown>[]

    const payload = redactPayload({
      taskId: task.id,
      projectId: task.projectId,
      stage: task.stage,
      specVersion: task.specVersion,
      lockedSpecHash: task.lockedSpecHash,
      lockedSpecText: task.lockedSpecText,
      mustPreserveItemIds: task.mustPreserveItemIds,
      acceptanceItems: task.acceptanceItems,
      messageCount: messages.length,
      messages,
      runs,
      substeps,
      privacyDomain: 'LOCAL_ONLY',
    })

    const ts = now()
    const res = db
      .prepare(
        `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
         VALUES (?, ?, 'final_archive', ?, 'pending', 0, 0, ?);`,
      )
      .run(task.id, task.specVersion, JSON.stringify(payload), ts)
    const outboxRow = db
      .prepare('SELECT * FROM memory_outbox WHERE id = ?;')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>
    const outbox = decodeOutboxRow(outboxRow)
    emit({
      type: 'outbox.enqueued',
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: { outboxId: outbox.id, kind: outbox.kind },
    })
    return outbox
  })
}

export interface TaskWorktreeRecord {
  taskId: string
  projectId: string
  worktreePath: string
  branchName: string
  baseHeadSha: string
  lastArtifactHash: string | null
  createdAt: number
  updatedAt: number
}

function decodeTaskWorktreeRow(row: Record<string, unknown>): TaskWorktreeRecord {
  return {
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    worktreePath: String(row.worktree_path),
    branchName: String(row.branch_name),
    baseHeadSha: String(row.base_head_sha),
    lastArtifactHash: row.last_artifact_hash == null ? null : String(row.last_artifact_hash),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function upsertTaskWorktree(
  store: TaskBoardStore,
  input: {
    taskId: string
    projectId: string
    worktreePath: string
    branchName: string
    baseHeadSha: string
    lastArtifactHash?: string | null
  },
): TaskWorktreeRecord {
  return store.writeControlTx((db, _emit, now) => {
    const ts = now()
    db.prepare(
      `INSERT INTO task_worktrees (
        task_id, project_id, worktree_path, branch_name, base_head_sha,
        last_artifact_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        worktree_path = excluded.worktree_path,
        branch_name = excluded.branch_name,
        base_head_sha = excluded.base_head_sha,
        last_artifact_hash = COALESCE(excluded.last_artifact_hash, task_worktrees.last_artifact_hash),
        updated_at = excluded.updated_at;`,
    ).run(
      input.taskId,
      input.projectId,
      input.worktreePath,
      input.branchName,
      input.baseHeadSha,
      input.lastArtifactHash ?? null,
      ts,
      ts,
    )
    const row = db
      .prepare('SELECT * FROM task_worktrees WHERE task_id = ?;')
      .get(input.taskId) as Record<string, unknown>
    return decodeTaskWorktreeRow(row)
  })
}

export function getTaskWorktree(store: TaskBoardStore, taskId: string): TaskWorktreeRecord | null {
  return store.readControl((db) => {
    const row = db
      .prepare('SELECT * FROM task_worktrees WHERE task_id = ?;')
      .get(taskId) as Record<string, unknown> | undefined
    return row ? decodeTaskWorktreeRow(row) : null
  })
}

export function updateTaskWorktreeHash(
  store: TaskBoardStore,
  taskId: string,
  artifactHash: string | null,
): void {
  store.writeControlTx((db, _emit, now) => {
    db.prepare('UPDATE task_worktrees SET last_artifact_hash = ?, updated_at = ? WHERE task_id = ?;').run(
      artifactHash,
      now(),
      taskId,
    )
  })
}

export function deleteTaskWorktreeRecord(store: TaskBoardStore, taskId: string): void {
  store.writeControlTx((db) => {
    db.prepare('DELETE FROM task_worktrees WHERE task_id = ?;').run(taskId)
  })
}
