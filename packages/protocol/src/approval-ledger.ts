/**
 * Zero-dependency persistent approval ledger & E-Stop store ports,
 * RFC 8785 (JCS) deterministic JSON canonicalization, and capability fingerprint serialization.
 */

import type { CapabilityDescriptor, CapabilitySideEffects } from './capability.js'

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

export type ApprovalSideEffects = Extract<CapabilitySideEffects, 'write' | 'physical'>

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
    if (converted !== obj) {
      return serializeJcsNode(converted, depth + 1, seen)
    }
  }

  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = []
      for (let i = 0; i < obj.length; i += 1) {
        const elem = obj[i]
        if (elem === undefined || typeof elem === 'function' || typeof elem === 'symbol') {
          parts.push('null')
        } else {
          parts.push(serializeJcsNode(elem, depth + 1, seen))
        }
      }
      return `[${parts.join(',')}]`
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

/**
 * Deterministic JSON Canonicalization Scheme (RFC 8785, JCS).
 * Produces byte-identical canonical JSON across runtimes for SHA-256 signing & hashing.
 */
export function canonicalizeJsonJcs(value: unknown): string {
  return serializeJcsNode(value, 0, new Set<object>())
}

/**
 * Deterministically serializes a capability descriptor for Manifest SHA-256 Anti-Rug-Pull pinning.
 * Any change to method, kind, description, exposeToAgent, sideEffects, or schemas changes the output.
 */
export function serializeCapabilityForFingerprint(
  nodeId: string,
  cap: Readonly<CapabilityDescriptor>,
): string {
  return canonicalizeJsonJcs({
    nodeId,
    method: cap.id,
    kind: cap.kind,
    description: cap.description,
    exposeToAgent: cap.exposeToAgent === true,
    sideEffects: cap.sideEffects ?? 'unknown',
    inputSchema: cap.inputSchema ?? null,
    outputSchema: cap.outputSchema ?? null,
  })
}
