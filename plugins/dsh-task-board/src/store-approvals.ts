import type { DatabaseSync } from 'node:sqlite'
import {
  resolveEstopScope,
  type ApprovalLedgerPort,
  type ApprovalRecord,
  type ApprovalSideEffects,
  type ApprovalState,
  type ClaimApprovalExecutionInput,
  type CompleteApprovalExecutionInput,
  type CreateApprovalRequestInput,
  type DecideApprovalInput,
  type EstopLatchRecord,
  type EstopScope,
  type EstopStorePort,
  type SupersedeApprovalsFilter,
} from './approval-types.js'
import type { TaskBoardStore } from './store.js'
import { assertNonEmptyString } from './store-decoders.js'
import { BoardDomainError } from './types.js'

export * from './approval-types.js'

function decodeApprovalRow(row: Record<string, unknown>): ApprovalRecord {
  return {
    id: Number(row.id),
    requestKey: String(row.request_key),
    tenantId: String(row.tenant_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    specVersion: Number(row.spec_version),
    policyVersion: Number(row.policy_version),
    nodeId: String(row.node_id),
    method: String(row.method),
    sideEffects: String(row.side_effects) as ApprovalSideEffects,
    paramsSha256: String(row.params_sha256),
    paramsSummaryJson: String(row.params_summary_json),
    requesterPrincipal: String(row.requester_principal),
    state: String(row.state) as ApprovalState,
    decisionActor: row.decision_actor == null ? null : String(row.decision_actor),
    decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    createdAtMs: Number(row.created_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    decidedAtMs: row.decided_at_ms == null ? null : Number(row.decided_at_ms),
    executedAtMs: row.executed_at_ms == null ? null : Number(row.executed_at_ms),
    executionError: row.execution_error == null ? null : String(row.execution_error),
    manifestFingerprint: row.manifest_fingerprint == null ? null : String(row.manifest_fingerprint),
  }
}

function decodeEstopRow(row: Record<string, unknown>): EstopLatchRecord {
  return {
    scopeKey: String(row.scope_key),
    tenantId: String(row.tenant_id),
    nodeId: row.node_id == null ? null : String(row.node_id),
    latched: Number(row.latched) === 1,
    reason: String(row.reason),
    latchedBy: String(row.latched_by),
    latchedAtMs: Number(row.latched_at_ms),
    resetBy: row.reset_by == null ? null : String(row.reset_by),
    resetAtMs: row.reset_at_ms == null ? null : Number(row.reset_at_ms),
  }
}

const LIVE_TASK_FENCE_SQL = `(
  task_id IS NULL OR EXISTS (
    SELECT 1 FROM tasks t
    WHERE t.id = approvals.task_id
      AND t.spec_version = approvals.spec_version
      AND t.paused = 0
      AND t.stage NOT IN ('done', 'cancelled')
  )
)`

const ESTOP_CLEAR_SQL = `NOT EXISTS (
  SELECT 1 FROM estop_latches e
  WHERE e.latched = 1
    AND (
      e.scope_key = 'global'
      OR e.scope_key = ('tenant:' || approvals.tenant_id)
      OR e.scope_key = ('node:' || approvals.tenant_id || ':' || approvals.node_id)
    )
)`

function upsertEstopLatchTx(
  db: DatabaseSync,
  input: { scope?: EstopScope; reason: string; latchedBy: string; nowMs: number },
): EstopLatchRecord {
  const { scopeKey, tenantId, nodeId } = resolveEstopScope(input.scope)
  const reason = assertNonEmptyString(input.reason, 'estop.reason')
  const latchedBy = assertNonEmptyString(input.latchedBy, 'estop.latchedBy')
  db.prepare(
    `INSERT INTO estop_latches (
      scope_key, tenant_id, node_id, latched, reason, latched_by, latched_at_ms, reset_by, reset_at_ms
    ) VALUES (?, ?, ?, 1, ?, ?, ?, NULL, NULL)
    ON CONFLICT(scope_key) DO UPDATE SET
      tenant_id = excluded.tenant_id, node_id = excluded.node_id, latched = 1,
      reason = excluded.reason, latched_by = excluded.latched_by,
      latched_at_ms = excluded.latched_at_ms, reset_by = NULL, reset_at_ms = NULL;`,
  ).run(scopeKey, tenantId, nodeId, reason, latchedBy, input.nowMs)

  // Invariant A3: E-Stop trigger atomically supersedes all pending/approved approvals in scope
  if (scopeKey === 'global') {
    supersedeApprovalsTx(db, { reason: `estop:${reason}`, nowMs: input.nowMs })
  } else if (nodeId) {
    supersedeApprovalsTx(db, { tenantId, nodeId, reason: `estop:${reason}`, nowMs: input.nowMs })
  } else {
    supersedeApprovalsTx(db, { tenantId, reason: `estop:${reason}`, nowMs: input.nowMs })
  }

  const row = db
    .prepare('SELECT * FROM estop_latches WHERE scope_key = ?;')
    .get(scopeKey) as Record<string, unknown>
  return decodeEstopRow(row)
}

/**
 * Atomic helper usable inside any `BEGIN IMMEDIATE` transaction (task pause/cancel/spec bump,
 * policy bump, manifest drift, or E-Stop trigger) to supersede affected `pending`/`approved` rows.
 */
export function supersedeApprovalsTx(
  db: DatabaseSync,
  filter: SupersedeApprovalsFilter,
  fallbackNowMs?: number,
): number {
  const clauses = ["state IN ('pending', 'approved')"]
  const params: (string | number)[] = []
  if (filter.tenantId) {
    clauses.push('tenant_id = ?')
    params.push(filter.tenantId)
  }
  if (filter.taskId) {
    clauses.push('task_id = ?')
    params.push(filter.taskId)
  }
  if (filter.nodeId) {
    clauses.push('node_id = ?')
    params.push(filter.nodeId)
  }
  if (filter.method) {
    clauses.push('method = ?')
    params.push(filter.method)
  }
  if (typeof filter.policyVersionBelow === 'number') {
    clauses.push('policy_version < ?')
    params.push(filter.policyVersionBelow)
  }
  if (typeof filter.expectedManifestFingerprint === 'string') {
    clauses.push('(manifest_fingerprint IS NOT NULL AND manifest_fingerprint != ?)')
    params.push(filter.expectedManifestFingerprint)
  }

  const ts = filter.nowMs ?? fallbackNowMs ?? Date.now()
  const reason = filter.reason?.trim() || 'superseded'
  const res = db
    .prepare(
      `UPDATE approvals
       SET state = 'superseded', decision_reason = ?, decided_at_ms = COALESCE(decided_at_ms, ?)
       WHERE ${clauses.join(' AND ')};`,
    )
    .run(reason, ts, ...params)
  return Number(res.changes ?? 0)
}

export class SqliteApprovalLedger implements ApprovalLedgerPort {
  constructor(private readonly store: TaskBoardStore) {}

  createRequest(input: CreateApprovalRequestInput): ApprovalRecord {
    const requestKey = assertNonEmptyString(input.requestKey, 'approval.requestKey')
    const nodeId = assertNonEmptyString(input.nodeId, 'approval.nodeId')
    const method = assertNonEmptyString(input.method, 'approval.method')
    const paramsSha256 = assertNonEmptyString(input.paramsSha256, 'approval.paramsSha256')
    const requesterPrincipal = assertNonEmptyString(
      input.requesterPrincipal,
      'approval.requesterPrincipal',
    )
    if (input.sideEffects !== 'write' && input.sideEffects !== 'physical') {
      throw new BoardDomainError('INVALID_INPUT', `Invalid sideEffects "${String(input.sideEffects)}"`, 400)
    }
    if (!Number.isInteger(input.policyVersion) || input.policyVersion < 1) {
      throw new BoardDomainError('INVALID_INPUT', 'policyVersion must be a positive integer', 400)
    }
    if (!Number.isFinite(input.expiresAtMs)) {
      throw new BoardDomainError('INVALID_INPUT', 'expiresAtMs must be a finite timestamp', 400)
    }

    return this.store.writeControlTx((db, _emit, now) => {
      const ts = now()
      const tenantId = input.tenantId?.trim() || 'default'
      const taskId = input.taskId?.trim() || null
      let specVersion = input.specVersion ?? 0

      if (taskId) {
        const taskRow = db
          .prepare('SELECT spec_version, paused, stage FROM tasks WHERE id = ?;')
          .get(taskId) as Record<string, unknown> | undefined
        if (!taskRow) throw new BoardDomainError('NOT_FOUND', `Task "${taskId}" not found`, 404)
        const stage = String(taskRow.stage)
        if (Number(taskRow.paused) === 1 || stage === 'done' || stage === 'cancelled') {
          throw new BoardDomainError('CONFLICT', `Task "${taskId}" is paused or terminal`, 409)
        }
        if (input.specVersion === undefined) {
          specVersion = Number(taskRow.spec_version)
        } else if (input.specVersion !== Number(taskRow.spec_version)) {
          throw new BoardDomainError('STALE_SPEC_VERSION', 'Approval specVersion mismatch', 409)
        }
      }

      try {
        const res = db
          .prepare(
            `INSERT INTO approvals (
              request_key, tenant_id, task_id, spec_version, policy_version,
              node_id, method, side_effects, params_sha256, params_summary_json,
              requester_principal, state, created_at_ms, expires_at_ms, manifest_fingerprint
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?);`,
          )
          .run(
            requestKey, tenantId, taskId, specVersion, input.policyVersion,
            nodeId, method, input.sideEffects, paramsSha256, input.paramsSummaryJson || '{}',
            requesterPrincipal, ts, Math.floor(input.expiresAtMs), input.manifestFingerprint?.trim() || null,
          )
        const row = db
          .prepare('SELECT * FROM approvals WHERE id = ?;')
          .get(Number(res.lastInsertRowid)) as Record<string, unknown>
        return decodeApprovalRow(row)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/UNIQUE/i.test(msg)) {
          throw new BoardDomainError(
            'APPROVAL_ALREADY_RESOLVED',
            `Duplicate approval request_key "${requestKey}" rejected`,
            409,
            { requestKey },
          )
        }
        throw err
      }
    })
  }

  getById(id: number): ApprovalRecord | undefined {
    return this.store.readControl((db) => {
      const row = db.prepare('SELECT * FROM approvals WHERE id = ?;').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? decodeApprovalRow(row) : undefined
    })
  }

  getByRequestKey(requestKey: string): ApprovalRecord | undefined {
    return this.store.readControl((db) => {
      const row = db.prepare('SELECT * FROM approvals WHERE request_key = ?;').get(requestKey) as
        | Record<string, unknown>
        | undefined
      return row ? decodeApprovalRow(row) : undefined
    })
  }

  listApprovals(filter: { state?: ApprovalState; taskId?: string; nodeId?: string } = {}): ApprovalRecord[] {
    return this.store.readControl((db) => {
      const clauses: string[] = []
      const params: (string | number)[] = []
      if (filter.state) { clauses.push('state = ?'); params.push(filter.state) }
      if (filter.taskId) { clauses.push('task_id = ?'); params.push(filter.taskId) }
      if (filter.nodeId) { clauses.push('node_id = ?'); params.push(filter.nodeId) }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = db
        .prepare(`SELECT * FROM approvals ${where} ORDER BY id DESC LIMIT 200;`)
        .all(...params) as Record<string, unknown>[]
      return rows.map(decodeApprovalRow)
    })
  }

  /** Invariant A1: atomic first-writer-wins decision with live task, expiry & policy_version fences. */
  decide(input: DecideApprovalInput): ApprovalRecord | null {
    if (input.decision !== 'approved' && input.decision !== 'denied') {
      throw new BoardDomainError('INVALID_INPUT', 'decision must be "approved" or "denied"', 400)
    }
    const actor = assertNonEmptyString(input.actor, 'decision.actor')
    return this.store.writeControlTx((db, _emit, now) => {
      const nowMs = input.nowMs ?? now()
      const res = db
        .prepare(
          `UPDATE approvals
           SET state = ?, decision_actor = ?, decision_reason = ?, decided_at_ms = ?
           WHERE id = ? AND state = 'pending' AND expires_at_ms > ? AND policy_version = ?
             AND ${LIVE_TASK_FENCE_SQL};`,
        )
        .run(input.decision, actor, input.reason?.trim() || null, nowMs, input.id, nowMs, input.policyVersion)
      if (Number(res.changes ?? 0) !== 1) {
        db.prepare(
          `UPDATE approvals SET state = 'expired', decided_at_ms = COALESCE(decided_at_ms, ?)
           WHERE id = ? AND state = 'pending' AND expires_at_ms <= ?;`,
        ).run(nowMs, input.id, nowMs)
        return null
      }
      return decodeApprovalRow(db.prepare('SELECT * FROM approvals WHERE id = ?;').get(input.id) as Record<string, unknown>)
    })
  }

  /** Invariant A2: atomic single-use `approved -> executing` claim verifying JCS hash, policy, task & E-Stop. */
  claimForExecution(input: ClaimApprovalExecutionInput): ApprovalRecord | null {
    return this.store.writeControlTx((db, _emit, now) => {
      const nowMs = input.nowMs ?? now()
      const fp = input.manifestFingerprint?.trim() || null
      const res = db
        .prepare(
          `UPDATE approvals
           SET state = 'executing', executed_at_ms = ?
           WHERE id = ? AND state = 'approved' AND expires_at_ms > ?
             AND params_sha256 = ? AND policy_version = ?
             AND (? IS NULL OR manifest_fingerprint IS NULL OR manifest_fingerprint = ?)
             AND ${LIVE_TASK_FENCE_SQL}
             AND ${ESTOP_CLEAR_SQL};`,
        )
        .run(nowMs, input.id, nowMs, input.paramsSha256, input.policyVersion, fp, fp)
      if (Number(res.changes ?? 0) !== 1) return null
      return decodeApprovalRow(db.prepare('SELECT * FROM approvals WHERE id = ?;').get(input.id) as Record<string, unknown>)
    })
  }

  /** Invariant A4: transitions `executing` -> terminal outcome; `'uncertain'` latches node E-Stop and never retries. */
  completeExecution(input: CompleteApprovalExecutionInput): ApprovalRecord | null {
    if (input.outcome !== 'executed' && input.outcome !== 'failed' && input.outcome !== 'uncertain') {
      throw new BoardDomainError('INVALID_INPUT', 'Invalid execution outcome', 400)
    }
    return this.store.writeControlTx((db, _emit, now) => {
      const nowMs = input.nowMs ?? now()
      const errorText = input.error?.trim() || null
      const res = db
        .prepare(
          `UPDATE approvals
           SET state = ?, executed_at_ms = COALESCE(executed_at_ms, ?), execution_error = ?
           WHERE id = ? AND state = 'executing';`,
        )
        .run(input.outcome, nowMs, errorText, input.id)
      if (Number(res.changes ?? 0) !== 1) return null

      const record = decodeApprovalRow(
        db.prepare('SELECT * FROM approvals WHERE id = ?;').get(input.id) as Record<string, unknown>,
      )
      if (input.outcome === 'uncertain') {
        upsertEstopLatchTx(db, {
          scope: { tenantId: record.tenantId, nodeId: record.nodeId },
          reason: `approval_uncertain:${record.id}:${errorText ?? 'RPC_TIMEOUT_OR_DISCONNECT'}`,
          latchedBy: 'system:approval-uncertain',
          nowMs,
        })
      }
      return record
    })
  }

  markUncertain(id: number, error = 'RPC_TIMEOUT', nowMs?: number): ApprovalRecord | null {
    return this.completeExecution({ id, outcome: 'uncertain', error, nowMs })
  }

  /** Invariant A3: supersedes all matching `pending`/`approved` rows. */
  supersede(filter: SupersedeApprovalsFilter): number {
    return this.store.writeControlTx((db, _emit, now) => supersedeApprovalsTx(db, filter, now()))
  }

  supersedeApprovals(filter: SupersedeApprovalsFilter): number {
    return this.supersede(filter)
  }

  /** Invariant A4 startup recovery: orphan `executing` rows -> terminal `'uncertain'` + persisted E-Stop latch. */
  recoverOrphanExecutions(nowMs?: number): ApprovalRecord[] {
    return this.store.writeControlTx((db, _emit, now) => {
      const ts = nowMs ?? now()
      const orphanRows = db
        .prepare("SELECT * FROM approvals WHERE state = 'executing' ORDER BY id ASC;")
        .all() as Record<string, unknown>[]
      if (orphanRows.length === 0) return []

      const recovered: ApprovalRecord[] = []
      const updateStmt = db.prepare(
        `UPDATE approvals
         SET state = 'uncertain', executed_at_ms = COALESCE(executed_at_ms, ?),
             execution_error = COALESCE(execution_error, 'Recovered orphan executing approval on startup')
         WHERE id = ? AND state = 'executing';`,
      )
      const selectStmt = db.prepare('SELECT * FROM approvals WHERE id = ?;')
      for (const row of orphanRows) {
        const id = Number(row.id)
        if (Number(updateStmt.run(ts, id).changes ?? 0) === 1) {
          const updated = decodeApprovalRow(selectStmt.get(id) as Record<string, unknown>)
          recovered.push(updated)
          upsertEstopLatchTx(db, {
            scope: { tenantId: updated.tenantId, nodeId: updated.nodeId },
            reason: `orphan_executing_recovered:${updated.id}`,
            latchedBy: 'system:startup-recovery',
            nowMs: ts,
          })
        }
      }
      return recovered
    })
  }

  recoverExecutingApprovals(nowMs?: number): ApprovalRecord[] {
    return this.recoverOrphanExecutions(nowMs)
  }
}

export class SqliteEstopStore implements EstopStorePort {
  constructor(private readonly store: TaskBoardStore) {}

  latch(input: {
    scope?: EstopScope
    reason: string
    latchedBy: string
    nowMs?: number
  }): EstopLatchRecord {
    return this.store.writeControlTx((db, _emit, now) =>
      upsertEstopLatchTx(db, {
        scope: input.scope,
        reason: input.reason,
        latchedBy: input.latchedBy,
        nowMs: input.nowMs ?? now(),
      }),
    )
  }

  reset(input: {
    scope?: EstopScope
    resetBy: string
    reason?: string
    nowMs?: number
  }): EstopLatchRecord | null {
    const resetBy = assertNonEmptyString(input.resetBy, 'estop.resetBy')
    const { scopeKey } = resolveEstopScope(input.scope)
    return this.store.writeControlTx((db, _emit, now) => {
      const ts = input.nowMs ?? now()
      const res = db
        .prepare('UPDATE estop_latches SET latched = 0, reset_by = ?, reset_at_ms = ? WHERE scope_key = ? AND latched = 1;')
        .run(resetBy, ts, scopeKey)
      if (Number(res.changes ?? 0) !== 1) return null
      return decodeEstopRow(db.prepare('SELECT * FROM estop_latches WHERE scope_key = ?;').get(scopeKey) as Record<string, unknown>)
    })
  }

  isLatched(scope?: EstopScope): boolean {
    const keys = ['global']
    const tenantId = scope?.tenantId?.trim() || 'default'
    if (scope?.tenantId?.trim() || scope?.nodeId?.trim()) keys.push(`tenant:${tenantId}`)
    if (scope?.nodeId?.trim()) keys.push(`node:${tenantId}:${scope.nodeId.trim()}`)
    const placeholders = keys.map(() => '?').join(', ')
    return this.store.readControl((db) =>
      Boolean(
        db
          .prepare(`SELECT 1 AS hit FROM estop_latches WHERE latched = 1 AND scope_key IN (${placeholders}) LIMIT 1;`)
          .get(...keys),
      ),
    )
  }

  listActiveLatches(tenantId?: string): EstopLatchRecord[] {
    return this.store.readControl((db) => {
      const rows = tenantId?.trim()
        ? (db
            .prepare(
              `SELECT * FROM estop_latches
               WHERE latched = 1 AND (scope_key = 'global' OR tenant_id = ?)
               ORDER BY latched_at_ms DESC, scope_key ASC;`,
            )
            .all(tenantId.trim()) as Record<string, unknown>[])
        : (db
            .prepare('SELECT * FROM estop_latches WHERE latched = 1 ORDER BY latched_at_ms DESC, scope_key ASC;')
            .all() as Record<string, unknown>[])
      return rows.map(decodeEstopRow)
    })
  }
}

export function createApprovalLedger(store: TaskBoardStore): SqliteApprovalLedger {
  return new SqliteApprovalLedger(store)
}

export function createEstopStore(store: TaskBoardStore): SqliteEstopStore {
  return new SqliteEstopStore(store)
}
