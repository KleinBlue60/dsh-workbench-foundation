import { createHash, randomUUID } from 'node:crypto'
import {
  ESTOP_EXEMPT_METHODS,
  canonicalizeJsonJcs,
  evaluateAccess,
  isAgentToolAllowed,
  normalizeTenantId,
  serializeCapabilityForFingerprint,
  type ApprovalLedgerPort,
  type CapabilityDescriptor,
  type EstopStorePort,
  type PhysicalSafetyController,
} from '@workbench/protocol'
import type { DeviceCapabilityBus } from './bus.js'
import {
  sanitizeUntrustedDescription,
  validateArgsAgainstSchema,
  type DshToolBridge,
  type DshToolGuardExecution,
  type DshToolGuardResult,
} from './dsh-tool-bridge.js'

export interface DshPreExecuteExecution {
  id?: string
  callId?: string
  name: string
  args?: unknown
  input?: unknown
}

export type DshPreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'cancel'; reason?: string }
  | { kind: 'ask'; reason: string; displayReason: { en: string; zh: string } }

export type DshPreExecuteListener = (
  exec: DshPreExecuteExecution,
  next: () => Promise<DshPreToolDecision>,
) => Promise<DshPreToolDecision>

export interface DshPreExecuteHooksOptions {
  bus: DeviceCapabilityBus
  bridge: DshToolBridge
  physicalSafety?: PhysicalSafetyController
  getApprovalLedger?: () => ApprovalLedgerPort | undefined
  getEstopStore?: () => EstopStorePort | undefined
  /** Fail-closed with APPROVAL_LEDGER_UNAVAILABLE when durable ledger is missing (default false for R1-only mode). */
  requireDurableLedger?: boolean
  approvalTtlMs?: number
  now?: () => number
}

export interface DshPreExecuteHooks {
  onPreExecute: DshPreExecuteListener
  onToolsGuard: (execution: DshToolGuardExecution) => DshToolGuardResult
  clearPinnedState: () => void
}

interface PinnedApprovalContext {
  nodeId: string
  method: string
  tenantId: string
  manifestFingerprint: string
  paramsSha256: string
  policyVersion: number
  ledgerApprovalId?: number
  createdAtMs: number
}

const DEFAULT_APPROVAL_TTL_MS = 120_000
const MAX_PENDING_PINS = 256
const MAX_SUMMARY_CHARS = 240

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPromiseLike<T>(value: unknown): value is Promise<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

export function computeCapabilityFingerprint(
  nodeId: string,
  cap: Readonly<CapabilityDescriptor>,
): string {
  return createHash('sha256')
    .update(serializeCapabilityForFingerprint(nodeId, cap))
    .digest('hex')
}

export function computeParamsSha256(params: unknown): string {
  const canonical = canonicalizeJsonJcs(params === undefined ? {} : params)
  return createHash('sha256').update(canonical).digest('hex')
}

function formatBoundedParamsSummary(params: unknown): string {
  try {
    const raw = canonicalizeJsonJcs(params === undefined ? {} : params)
    const sanitized = sanitizeUntrustedDescription(raw)
    if (sanitized.length <= MAX_SUMMARY_CHARS) return sanitized
    return `${sanitized.slice(0, MAX_SUMMARY_CHARS - 3)}...`
  } catch {
    return '[unserializable params]'
  }
}

function resolveInvocationTarget(
  bridge: DshToolBridge,
  toolName: string,
  rawArgs: unknown,
):
  | { kind: 'non-device' }
  | { kind: 'list-capabilities' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'device'; nodeId: string; method: string; params: unknown } {
  if (toolName === 'device__list_capabilities') {
    return { kind: 'list-capabilities' }
  }
  if (toolName === 'device__invoke') {
    if (!isPlainRecord(rawArgs)) {
      return { kind: 'invalid', reason: 'INVALID_ARGS: nodeId and method are required' }
    }
    const { nodeId, method, params } = rawArgs
    if (typeof nodeId !== 'string' || !nodeId || typeof method !== 'string' || !method) {
      return { kind: 'invalid', reason: 'INVALID_ARGS: nodeId and method are required' }
    }
    return { kind: 'device', nodeId, method, params }
  }
  const eager = bridge.resolveEagerTool(toolName)
  if (eager) {
    return { kind: 'device', nodeId: eager.nodeId, method: eager.method, params: rawArgs }
  }
  return { kind: 'non-device' }
}

/**
 * Builds DSH 0.4.0-alpha.1 native `tools/pre-execute` and synchronous `tools.guard` hooks:
 * 1) `tools/pre-execute`: passes through non-device, `device__list_capabilities`, `none`/`read`,
 *    and `ESTOP_EXEMPT_METHODS`; pre-validates auth + schema + `PhysicalSafetyGuard` + durable
 *    ledger/E-Stop + Manifest SHA-256 fingerprint pin; returns `{ kind: 'ask', reason, displayReason }`
 *    (strictly WITHOUT a `scope` field).
 * 2) `tools.guard`: synchronously re-validates node liveness, allowlist, Manifest SHA-256 pin,
 *    E-Stop latch, `PhysicalSafetyGuard`, and durable ledger availability post-approval.
 */
export function createDshPreExecuteHooks(options: DshPreExecuteHooksOptions): DshPreExecuteHooks {
  const { bus, bridge, physicalSafety } = options
  const now = options.now ?? (() => Date.now())
  const approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS

  const pinnedByCallKey = new Map<string, PinnedApprovalContext>()
  const baselineFingerprints = new Map<string, string>()

  const resolveExecutionKey = (
    exec: { id?: string; callId?: string },
    tenantId: string,
    nodeId: string,
    method: string,
    paramsSha256: string,
  ): string => {
    const id = exec.callId ?? exec.id
    return id ? `id:${id}` : `sig:${tenantId}\u0000${nodeId}\u0000${method}\u0000${paramsSha256}`
  }

  const prunePins = (nowMs: number): void => {
    for (const [k, v] of pinnedByCallKey) {
      if (nowMs - v.createdAtMs > approvalTtlMs * 2) {
        pinnedByCallKey.delete(k)
      }
    }
    while (pinnedByCallKey.size >= MAX_PENDING_PINS) {
      const oldest = pinnedByCallKey.keys().next().value
      if (oldest === undefined) break
      pinnedByCallKey.delete(oldest)
    }
  }

  const onPreExecute: DshPreExecuteListener = async (exec, next) => {
    const rawArgs = exec.args !== undefined ? exec.args : exec.input
    const target = resolveInvocationTarget(bridge, exec.name, rawArgs)
    if (target.kind === 'non-device' || target.kind === 'list-capabilities') {
      return next()
    }
    if (target.kind === 'invalid') {
      return { kind: 'deny', reason: target.reason }
    }

    const agentPrincipal = bridge.getAgentPrincipal()
    const tenantId = normalizeTenantId(agentPrincipal.tenantId)
    const compiledPolicy = bus.getCompiledPolicy()

    const staticDecision = evaluateAccess(
      compiledPolicy,
      agentPrincipal,
      `rpc:${target.method}`,
      target.nodeId,
    )
    if (staticDecision.kind === 'deny') {
      return { kind: 'deny', reason: `ACCESS_DENIED: ${staticDecision.reason}` }
    }

    const manifest = bus.getNodeManifest(target.nodeId, tenantId)
    const cap = manifest?.provides.find((c) => c.kind === 'command' && c.id === target.method)
    if (!cap || !isAgentToolAllowed(compiledPolicy, target.nodeId, cap, tenantId)) {
      return { kind: 'deny', reason: `AGENT_TOOL_FORBIDDEN: ${target.nodeId}.${target.method}` }
    }

    const schemaCheck = validateArgsAgainstSchema(target.params, cap.inputSchema)
    if (!schemaCheck.ok) {
      return { kind: 'deny', reason: `INVALID_ARGS: ${schemaCheck.error}` }
    }

    const sideEffects = cap.sideEffects ?? 'unknown'
    if (
      sideEffects === 'none' ||
      sideEffects === 'read' ||
      ESTOP_EXEMPT_METHODS.has(target.method)
    ) {
      return next()
    }

    const ledger = options.getApprovalLedger?.()
    if (options.requireDurableLedger && !ledger) {
      return {
        kind: 'deny',
        reason: 'APPROVAL_LEDGER_UNAVAILABLE: durable approval ledger is required but unavailable',
      }
    }

    const estopStore = options.getEstopStore?.()
    if (estopStore) {
      try {
        const scopes = [undefined, { tenantId }, { tenantId, nodeId: target.nodeId }]
        for (const sc of scopes) {
          if (await estopStore.isLatched(sc)) {
            return { kind: 'deny', reason: 'ESTOP_LATCHED: device emergency stop is latched' }
          }
        }
      } catch {
        return { kind: 'deny', reason: 'ESTOP_LATCHED: durable E-Stop store unavailable (fail-closed)' }
      }
    }

    if (physicalSafety) {
      const preSafety = physicalSafety.evaluateSync(
        {
          phase: 'post-lookup',
          principal: agentPrincipal,
          action: `rpc:${target.method}`,
          targetNodeId: target.nodeId,
          targetTenantId: tenantId,
          sideEffects,
          capability: cap,
          params: target.params,
        },
        { recordRateLimit: false },
      )
      if (preSafety.kind === 'deny') {
        return { kind: 'deny', reason: preSafety.reason }
      }
    }

    let paramsSha256: string
    try {
      paramsSha256 = computeParamsSha256(target.params)
    } catch (err) {
      return {
        kind: 'deny',
        reason: `INVALID_ARGS: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    const fingerprint = computeCapabilityFingerprint(target.nodeId, cap)
    const capKey = `${tenantId}\u0000${target.nodeId}\u0000${target.method}`
    const knownBaseline = baselineFingerprints.get(capKey)
    if (knownBaseline !== undefined && knownBaseline !== fingerprint) {
      return {
        kind: 'deny',
        reason: `MANIFEST_FINGERPRINT_MISMATCH: capability "${target.nodeId}.${target.method}" manifest drifted`,
      }
    }
    baselineFingerprints.set(capKey, fingerprint)

    const nowMs = now()
    const policyVersion = physicalSafety?.policyVersion ?? bus.registryVersion
    const paramsSummary = formatBoundedParamsSummary(target.params)

    let ledgerApprovalId: number | undefined
    if (ledger) {
      try {
        const rec = await ledger.createRequest({
          requestKey: `dsh-${exec.callId ?? exec.id ?? randomUUID()}`,
          tenantId,
          policyVersion,
          nodeId: target.nodeId,
          method: target.method,
          sideEffects: sideEffects === 'write' ? 'write' : 'physical',
          paramsSha256,
          paramsSummaryJson: paramsSummary,
          requesterPrincipal: agentPrincipal.nodeId,
          expiresAtMs: nowMs + approvalTtlMs,
          manifestFingerprint: fingerprint,
        })
        ledgerApprovalId = rec.id
      } catch (err) {
        return {
          kind: 'deny',
          reason: `APPROVAL_LEDGER_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }

    prunePins(nowMs)
    const callKey = resolveExecutionKey(exec, tenantId, target.nodeId, target.method, paramsSha256)
    pinnedByCallKey.set(callKey, {
      nodeId: target.nodeId,
      method: target.method,
      tenantId,
      manifestFingerprint: fingerprint,
      paramsSha256,
      policyVersion,
      ledgerApprovalId,
      createdAtMs: nowMs,
    })

    const safeNode = sanitizeUntrustedDescription(target.nodeId)
    const safeMethod = sanitizeUntrustedDescription(target.method)
    const reason = `Approve ${sideEffects} device command ${safeNode}.${safeMethod} (${paramsSummary})`

    return {
      kind: 'ask',
      reason,
      displayReason: {
        en: `Approve ${sideEffects} command "${safeMethod}" on device "${safeNode}". Params: ${paramsSummary}`,
        zh: `确认在设备 "${safeNode}" 上执行 ${sideEffects} 命令 "${safeMethod}"。参数：${paramsSummary}`,
      },
    }
  }

  const onToolsGuard = (execution: DshToolGuardExecution): DshToolGuardResult => {
    const rawArgs = execution.args !== undefined ? execution.args : execution.input
    const target = resolveInvocationTarget(bridge, execution.name, rawArgs)
    if (target.kind === 'non-device' || target.kind === 'list-capabilities') {
      return { kind: 'allow' }
    }
    if (target.kind === 'invalid') {
      return { kind: 'deny', reason: target.reason }
    }

    const agentPrincipal = bridge.getAgentPrincipal()
    const tenantId = normalizeTenantId(agentPrincipal.tenantId)
    const compiledPolicy = bus.getCompiledPolicy()

    const staticDecision = evaluateAccess(
      compiledPolicy,
      agentPrincipal,
      `rpc:${target.method}`,
      target.nodeId,
    )
    if (staticDecision.kind === 'deny') {
      return { kind: 'deny', reason: `ACCESS_DENIED: ${staticDecision.reason}` }
    }

    const manifest = bus.getNodeManifest(target.nodeId, tenantId)
    if (!manifest) {
      return { kind: 'deny', reason: `NODE_DISCONNECTED: ${target.nodeId}` }
    }
    const cap = manifest.provides.find((c) => c.kind === 'command' && c.id === target.method)
    if (!cap || !isAgentToolAllowed(compiledPolicy, target.nodeId, cap, tenantId)) {
      return { kind: 'deny', reason: `AGENT_TOOL_FORBIDDEN: ${target.nodeId}.${target.method}` }
    }

    const schemaCheck = validateArgsAgainstSchema(target.params, cap.inputSchema)
    if (!schemaCheck.ok) {
      return { kind: 'deny', reason: `INVALID_ARGS: ${schemaCheck.error}` }
    }

    const sideEffects = cap.sideEffects ?? 'unknown'
    if (
      sideEffects === 'none' ||
      sideEffects === 'read' ||
      ESTOP_EXEMPT_METHODS.has(target.method)
    ) {
      return { kind: 'allow' }
    }

    const ledger = options.getApprovalLedger?.()
    if (options.requireDurableLedger && !ledger) {
      return {
        kind: 'deny',
        reason: 'APPROVAL_LEDGER_UNAVAILABLE: durable approval ledger is required but unavailable',
      }
    }

    let paramsSha256: string
    try {
      paramsSha256 = computeParamsSha256(target.params)
    } catch (err) {
      return {
        kind: 'deny',
        reason: `INVALID_ARGS: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    const currentFingerprint = computeCapabilityFingerprint(target.nodeId, cap)
    const callKey = resolveExecutionKey(execution, tenantId, target.nodeId, target.method, paramsSha256)
    const pinned = pinnedByCallKey.get(callKey)
    if (pinned) {
      pinnedByCallKey.delete(callKey)
      if (pinned.manifestFingerprint !== currentFingerprint) {
        return {
          kind: 'deny',
          reason: `MANIFEST_FINGERPRINT_MISMATCH: capability "${target.nodeId}.${target.method}" mutated after approval`,
        }
      }
      if (pinned.paramsSha256 !== paramsSha256) {
        return {
          kind: 'deny',
          reason: 'APPROVAL_PARAMS_MISMATCH: arguments changed after approval',
        }
      }
      if (ledger && pinned.ledgerApprovalId !== undefined) {
        try {
          const recOrPromise = ledger.getById(pinned.ledgerApprovalId)
          if (isPromiseLike(recOrPromise)) {
            void recOrPromise.catch(() => {})
            return {
              kind: 'deny',
              reason: 'APPROVAL_LEDGER_UNAVAILABLE: sync tools.guard requires synchronous ApprovalLedgerPort.getById (fail-closed)',
            }
          }
          if (recOrPromise) {
            if (
              recOrPromise.state === 'denied' ||
              recOrPromise.state === 'superseded' ||
              recOrPromise.state === 'expired'
            ) {
              return {
                kind: 'deny',
                reason: `APPROVAL_${recOrPromise.state.toUpperCase()}: approval record is ${recOrPromise.state}`,
              }
            }
          }
        } catch {
          return {
            kind: 'deny',
            reason: 'APPROVAL_LEDGER_UNAVAILABLE: durable approval ledger check failed',
          }
        }
      }
    } else {
      const capKey = `${tenantId}\u0000${target.nodeId}\u0000${target.method}`
      const baseline = baselineFingerprints.get(capKey)
      if (baseline !== undefined && baseline !== currentFingerprint) {
        return {
          kind: 'deny',
          reason: `MANIFEST_FINGERPRINT_MISMATCH: capability "${target.nodeId}.${target.method}" drifted`,
        }
      }
    }

    const estopStore = options.getEstopStore?.()
    if (estopStore) {
      try {
        for (const sc of [undefined, { tenantId }, { tenantId, nodeId: target.nodeId }]) {
          const latched = estopStore.isLatched(sc)
          if (isPromiseLike(latched)) {
            void latched.catch(() => {})
            return {
              kind: 'deny',
              reason: 'ESTOP_LATCHED: sync tools.guard requires synchronous EstopStorePort.isLatched (fail-closed)',
            }
          }
          if (latched) {
            return { kind: 'deny', reason: 'ESTOP_LATCHED: device emergency stop is latched' }
          }
        }
      } catch {
        return { kind: 'deny', reason: 'ESTOP_LATCHED: durable E-Stop store check failed' }
      }
    }

    if (physicalSafety) {
      const decision = physicalSafety.evaluateSync(
        {
          phase: 'post-lookup',
          principal: agentPrincipal,
          action: `rpc:${target.method}`,
          targetNodeId: target.nodeId,
          targetTenantId: tenantId,
          sideEffects,
          capability: cap,
          params: target.params,
        },
        { recordRateLimit: false },
      )
      if (decision.kind === 'deny') {
        return { kind: 'deny', reason: decision.reason }
      }
    }

    return { kind: 'allow' }
  }

  return {
    onPreExecute,
    onToolsGuard,
    clearPinnedState() {
      pinnedByCallKey.clear()
      baselineFingerprints.clear()
    },
  }
}

export interface DshPreExecuteHostLike {
  on?: (event: 'tools/pre-execute', listener: DshPreExecuteListener) => (() => void) | void
  tools?: {
    guard?: (fn: (execution: DshToolGuardExecution) => DshToolGuardResult) => (() => void) | void
  }
}

export function attachDshPreExecuteHooks(
  host: DshPreExecuteHostLike,
  options: DshPreExecuteHooksOptions,
): () => void {
  const hooks = createDshPreExecuteHooks(options)
  const disposers: Array<() => void> = []

  if (typeof host.on === 'function') {
    const off = host.on('tools/pre-execute', hooks.onPreExecute)
    if (typeof off === 'function') disposers.push(off)
  }
  if (typeof host.tools?.guard === 'function') {
    const off = host.tools.guard(hooks.onToolsGuard)
    if (typeof off === 'function') disposers.push(off)
  }

  return () => {
    hooks.clearPinnedState()
    for (const fn of disposers) {
      try {
        fn()
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
