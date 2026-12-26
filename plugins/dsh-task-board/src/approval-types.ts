import { createHash } from 'node:crypto'

/**
 * Structurally identical to `@workbench/protocol`'s `approval-ledger.ts` ports so
 * `plugins/dsh-task-board` can `ctx.provide('approvalLedger', ...)` and
 * `ctx.provide('estopStore', ...)` with `dependencies: {}` and zero circular deps.
 */
export type ApprovalState =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'superseded'
  | 'executing'
  | 'executed'
  | 'failed'
  | 'uncertain'

export type ApprovalSideEffects = 'write' | 'physical'

export interface ApprovalRecord {
  id: number
  requestKey: string
  tenantId: string
  taskId?: string | null
  specVersion: number
  policyVersion: number
  nodeId: string
  method: string
  sideEffects: ApprovalSideEffects
  paramsSha256: string
  paramsSummaryJson: string
  requesterPrincipal: string
  state: ApprovalState
  decisionActor?: string | null
  decisionReason?: string | null
  createdAtMs: number
  expiresAtMs: number
  decidedAtMs?: number | null
  executedAtMs?: number | null
  executionError?: string | null
  manifestFingerprint?: string | null
}

export interface CreateApprovalRequestInput {
  requestKey: string
  tenantId?: string
  taskId?: string | null
  specVersion?: number
  policyVersion: number
  nodeId: string
  method: string
  sideEffects: ApprovalSideEffects
  paramsSha256: string
  paramsSummaryJson: string
  requesterPrincipal: string
  expiresAtMs: number
  manifestFingerprint?: string
}

export interface DecideApprovalInput {
  id: number
  decision: 'approved' | 'denied'
  actor: string
  reason?: string
  policyVersion: number
  nowMs?: number
}

export interface ClaimApprovalExecutionInput {
  id: number
  paramsSha256: string
  policyVersion: number
  nowMs?: number
  manifestFingerprint?: string
}

export interface CompleteApprovalExecutionInput {
  id: number
  outcome: 'executed' | 'failed' | 'uncertain'
  error?: string
  nowMs?: number
}

export interface SupersedeApprovalsFilter {
  tenantId?: string
  taskId?: string
  nodeId?: string
  method?: string
  reason?: string
  nowMs?: number
  policyVersionBelow?: number
  expectedManifestFingerprint?: string
}

export interface ApprovalLedgerPort {
  createRequest(input: CreateApprovalRequestInput): Promise<ApprovalRecord> | ApprovalRecord
  getById(id: number): Promise<ApprovalRecord | undefined> | ApprovalRecord | undefined
  getByRequestKey(requestKey: string): Promise<ApprovalRecord | undefined> | ApprovalRecord | undefined
  decide(input: DecideApprovalInput): Promise<ApprovalRecord | null> | ApprovalRecord | null
  claimForExecution(
    input: ClaimApprovalExecutionInput,
  ): Promise<ApprovalRecord | null> | ApprovalRecord | null
  completeExecution(
    input: CompleteApprovalExecutionInput,
  ): Promise<ApprovalRecord | null> | ApprovalRecord | null
  supersede(filter: SupersedeApprovalsFilter): Promise<number> | number
  recoverOrphanExecutions(nowMs?: number): Promise<ApprovalRecord[]> | ApprovalRecord[]
}

export interface EstopScope {
  tenantId?: string
  nodeId?: string
}

export interface EstopLatchRecord {
  scopeKey: string
  tenantId: string
  nodeId?: string | null
  latched: boolean
  reason: string
  latchedBy: string
  latchedAtMs: number
  resetBy?: string | null
  resetAtMs?: number | null
}

export interface EstopStorePort {
  latch(input: {
    scope?: EstopScope
    reason: string
    latchedBy: string
    nowMs?: number
  }): Promise<EstopLatchRecord> | EstopLatchRecord
  reset(input: {
    scope?: EstopScope
    resetBy: string
    reason?: string
    nowMs?: number
  }): Promise<EstopLatchRecord | null> | EstopLatchRecord | null
  isLatched(scope?: EstopScope): Promise<boolean> | boolean
  listActiveLatches(tenantId?: string): Promise<EstopLatchRecord[]> | EstopLatchRecord[]
}

const MAX_JCS_DEPTH = 64

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function serializeJcsNode(value: unknown, depth: number, seen: Set<object>): string {
  if (depth > MAX_JCS_DEPTH) {
    throw new Error(`JCS_MAX_DEPTH_EXCEEDED: nesting exceeds ${MAX_JCS_DEPTH}`)
  }
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'boolean') return value ? 'true' : 'false'
  if (kind === 'string') return JSON.stringify(value)
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('JCS_INVALID_NUMBER: non-finite numbers are forbidden by RFC 8785')
    }
    if (Object.is(value, -0)) return '0'
    return JSON.stringify(value)
  }
  if (kind === 'undefined' || kind === 'bigint' || kind === 'symbol' || kind === 'function') {
    throw new Error(`JCS_UNSUPPORTED_VALUE: cannot canonicalize value of type "${kind}"`)
  }
  const obj = value as Record<string, unknown>
  if (seen.has(obj)) {
    throw new Error('JCS_CIRCULAR_REFERENCE: circular structures cannot be canonicalized')
  }
  if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') {
    const converted = (obj as { toJSON: () => unknown }).toJSON()
    if (converted !== obj) return serializeJcsNode(converted, depth + 1, seen)
  }
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      return `[${obj
        .map((elem) =>
          elem === undefined || typeof elem === 'function' || typeof elem === 'symbol'
            ? 'null'
            : serializeJcsNode(elem, depth + 1, seen),
        )
        .join(',')}]`
    }
    const keys = Object.keys(obj).sort(compareUtf16CodeUnits)
    const pairs: string[] = []
    for (const key of keys) {
      const propVal = obj[key]
      if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
        continue
      }
      pairs.push(`${JSON.stringify(key)}:${serializeJcsNode(propVal, depth + 1, seen)}`)
    }
    return `{${pairs.join(',')}}`
  } finally {
    seen.delete(obj)
  }
}

/** Deterministic RFC 8785 (JCS) canonical JSON serializer. */
export function canonicalizeJsonJcs(value: unknown): string {
  return serializeJcsNode(value, 0, new Set<object>())
}

/** Computes RFC 8785 JCS SHA-256 hex digest for approval parameter binding. */
export function computeApprovalParamsSha256(params: unknown): string {
  return createHash('sha256').update(canonicalizeJsonJcs(params), 'utf8').digest('hex')
}

export function resolveEstopScope(scope?: EstopScope): {
  scopeKey: string
  tenantId: string
  nodeId: string | null
} {
  const tenantId = scope?.tenantId?.trim() || 'default'
  const nodeId = scope?.nodeId?.trim() || null
  if (nodeId) return { scopeKey: `node:${tenantId}:${nodeId}`, tenantId, nodeId }
  if (scope?.tenantId?.trim()) return { scopeKey: `tenant:${tenantId}`, tenantId, nodeId: null }
  return { scopeKey: 'global', tenantId: 'default', nodeId: null }
}
