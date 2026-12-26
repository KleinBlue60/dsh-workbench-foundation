/**
 * ISO 10218-1/2:2025 aligned physical safety bounds, E-Stop latching,
 * and post-lookup monotonic security guard for Workbench Protocol v2.
 * Pure TypeScript leaf module: ZERO `node:*` or external runtime dependencies.
 */

import {
  DEFAULT_TENANT_ID,
  normalizeTenantId,
  type AccessPrincipal,
  type GuardContext,
  type GuardDecision,
  type MonotonicGuard,
} from './access.js'
import type { EstopLatchRecord, EstopScope, EstopStorePort } from './approval-ledger.js'

export const ESTOP_EXEMPT_METHODS: ReadonlySet<string> = new Set([
  'arm.estop',
  'arm.status',
  'phone.status',
  'phone.screenshot',
])

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_INSPECT_DEPTH = 32
const MAX_FUTURE_SKEW_MS = 30_000

export interface WorkspaceEnvelope {
  x: readonly [number, number]
  y: readonly [number, number]
  z: readonly [number, number]
}

export interface PhysicalRateLimit {
  maxCalls: number
  windowMs: number
}

export interface PhysicalBoundsRule {
  tenantId?: string
  nodeId: string
  method: string
  requiredFields?: readonly string[]
  numericRanges?: Record<string, readonly [number, number]>
  arrayElementRanges?: Record<string, ReadonlyArray<readonly [number, number]>>
  maxDeltaPerCall?: Record<string, number>
  maxVelocityPerSec?: number
  maxAccelPerSec2?: number
  commandTtlMs?: number
  workspaceEnvelope?: WorkspaceEnvelope
  rateLimit?: PhysicalRateLimit
}

export interface PhysicalSafetyConfig {
  rules?: readonly PhysicalBoundsRule[]
  estopStore?: EstopStorePort
  getLastState?: (nodeId: string, field: string, tenantId: string) => number | readonly number[] | undefined
  now?: () => number
  initialPolicyVersion?: number
  onEstopTriggered?: (event: { reason: string; scope?: EstopScope; latchedBy: string; atMs: number }) => void
  onEstopReset?: (event: { reason: string; scope?: EstopScope; resetBy: string; atMs: number }) => void
}

export interface PhysicalSafetyController {
  readonly guard: MonotonicGuard
  readonly policyVersion: number
  triggerEstop(reason: string, scope?: EstopScope, latchedBy?: string): void
  /** Only accepts `owner-inproc` principal; rejects Agent and remote-node reset and syncs EstopStorePort. */
  resetEstop(principal: AccessPrincipal, reason: string, scope?: EstopScope): void
  isEstopLatched(scope?: EstopScope): boolean
  syncFromStore(tenantId?: string): Promise<void>
  recordConfirmedState(
    nodeId: string,
    state: Record<string, number | readonly number[]>,
    tenantId?: string,
    atMs?: number,
  ): void
  setRules(rules: readonly PhysicalBoundsRule[]): void
  evaluateSync(req: GuardContext, opts?: { recordRateLimit?: boolean }): GuardDecision
}

interface StateSample { value: number | readonly number[]; atMs: number }
interface LatchEntry { reason: string; latchedBy: string; latchedAtMs: number }

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isPromiseLike = <T>(v: unknown): v is Promise<T> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function'
const deny = (reason: string): GuardDecision => ({ kind: 'deny', reason })

export function formatEstopScopeKey(scope?: EstopScope): string {
  if (!scope || (scope.tenantId === undefined && scope.nodeId === undefined)) return 'global'
  const tenant = normalizeTenantId(scope.tenantId)
  return scope.nodeId !== undefined ? `node:${tenant}:${scope.nodeId}` : `tenant:${tenant}`
}

const makeRuleKey = (tenantId: string | undefined, nodeId: string, method: string) =>
  `${normalizeTenantId(tenantId)}\u0000${nodeId}\u0000${method}`
const makeStateKey = (tenantId: string, nodeId: string, field: string) =>
  `${tenantId}\u0000${nodeId}\u0000${field}`

function inspectParamsDeep(value: unknown, path: string, depth: number, seen: Set<object>): string | undefined {
  if (depth > MAX_INSPECT_DEPTH) return `PHYSICAL_BOUNDS_EXCEEDED: nesting exceeds ${MAX_INSPECT_DEPTH} at ${path}`
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : `PHYSICAL_BOUNDS_EXCEEDED: non-finite number at ${path}`
  }
  if (value === null || typeof value !== 'object') return undefined
  if (seen.has(value)) return `PHYSICAL_BOUNDS_EXCEEDED: circular reference at ${path}`
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = inspectParamsDeep(value[i], `${path}[${i}]`, depth + 1, seen)
        if (err) return err
      }
      return undefined
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key)) return `PHYSICAL_BOUNDS_EXCEEDED: forbidden key "${key}" at ${path}`
      const err = inspectParamsDeep((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1, seen)
      if (err) return err
    }
    return undefined
  } finally {
    seen.delete(value)
  }
}

function computeDisplacement(prev: number | readonly number[], next: number | readonly number[]): number | undefined {
  if (typeof prev === 'number' && typeof next === 'number') return Math.abs(next - prev)
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === next.length) {
    let maxDiff = 0
    for (let i = 0; i < prev.length; i += 1) {
      const d = Math.abs((next[i] as number) - (prev[i] as number))
      if (d > maxDiff) maxDiff = d
    }
    return maxDiff
  }
  return undefined
}

function scopeFromRecord(rec: EstopLatchRecord): EstopScope | undefined {
  if (rec.scopeKey === 'global') return undefined
  return rec.nodeId ? { tenantId: rec.tenantId, nodeId: rec.nodeId } : { tenantId: rec.tenantId }
}

export function createPhysicalSafetyGuard(config: PhysicalSafetyConfig = {}): PhysicalSafetyController {
  const now = config.now ?? (() => Date.now())
  let policyVersion = config.initialPolicyVersion ?? 1

  const ruleMap = new Map<string, PhysicalBoundsRule>()
  const latches = new Map<string, LatchEntry>()
  const rateWindows = new Map<string, number[]>()
  const stateHistory = new Map<string, StateSample>()
  const lastVelocities = new Map<string, number>()

  const loadRules = (rules: readonly PhysicalBoundsRule[]) => {
    ruleMap.clear()
    for (const rule of rules) ruleMap.set(makeRuleKey(rule.tenantId, rule.nodeId, rule.method), rule)
  }
  loadRules(config.rules ?? [])

  const getLatchedEntry = (scope?: EstopScope): LatchEntry | undefined => {
    const globalEntry = latches.get('global')
    if (globalEntry) return globalEntry
    if (!scope || (scope.tenantId === undefined && scope.nodeId === undefined)) return undefined
    const tenant = normalizeTenantId(scope.tenantId)
    return latches.get(`tenant:${tenant}`) ?? (scope.nodeId !== undefined ? latches.get(`node:${tenant}:${scope.nodeId}`) : undefined)
  }

  const isEstopLatched = (scope?: EstopScope): boolean => getLatchedEntry(scope) !== undefined

  const triggerEstop = (reason: string, scope?: EstopScope, latchedBy = 'system'): void => {
    const atMs = now()
    latches.set(formatEstopScopeKey(scope), { reason, latchedBy, latchedAtMs: atMs })
    if (config.estopStore) {
      const res = config.estopStore.latch({ scope, reason, latchedBy, nowMs: atMs })
      if (isPromiseLike(res)) void res.catch(() => {})
    }
    config.onEstopTriggered?.({ reason, scope, latchedBy, atMs })
  }

  const resetEstop = (principal: AccessPrincipal, reason: string, scope?: EstopScope): void => {
    if (principal.trustTier !== 'owner-inproc') {
      throw new Error(`ESTOP_RESET_FORBIDDEN: only owner-inproc principal may reset E-Stop (got "${principal.trustTier}")`)
    }
    if (principal.tenantId !== undefined) {
      const ownerTenant = normalizeTenantId(principal.tenantId)
      if (!scope || (scope.tenantId === undefined && scope.nodeId === undefined)) {
        throw new Error('ESTOP_RESET_FORBIDDEN: tenant-scoped owner cannot reset global E-Stop')
      }
      if (normalizeTenantId(scope.tenantId) !== ownerTenant) {
        throw new Error('ESTOP_RESET_FORBIDDEN: cross-tenant E-Stop reset is forbidden')
      }
    }
    const atMs = now()
    latches.delete(formatEstopScopeKey(scope))
    if (config.estopStore) {
      const res = config.estopStore.reset({ scope, resetBy: principal.nodeId, reason, nowMs: atMs })
      if (isPromiseLike(res)) void res.catch(() => {})
    }
    config.onEstopReset?.({ reason, scope, resetBy: principal.nodeId, atMs })
  }

  const syncFromStore = async (tenantId?: string): Promise<void> => {
    if (!config.estopStore) return
    for (const rec of await config.estopStore.listActiveLatches(tenantId)) {
      if (!rec.latched) continue
      latches.set(formatEstopScopeKey(scopeFromRecord(rec)), {
        reason: rec.reason, latchedBy: rec.latchedBy, latchedAtMs: rec.latchedAtMs,
      })
    }
  }

  const recordConfirmedState = (
    nodeId: string,
    state: Record<string, number | readonly number[]>,
    tenantId: string = DEFAULT_TENANT_ID,
    atMs?: number,
  ): void => {
    const normTenant = normalizeTenantId(tenantId)
    const ts = atMs ?? now()
    for (const [field, value] of Object.entries(state)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        stateHistory.set(makeStateKey(normTenant, nodeId, field), { value, atMs: ts })
      } else if (Array.isArray(value) && value.every(isFiniteNum)) {
        stateHistory.set(makeStateKey(normTenant, nodeId, field), { value: [...value], atMs: ts })
      }
    }
  }

  const getPreviousState = (tenantId: string, nodeId: string, field: string): StateSample | undefined => {
    const ext = config.getLastState?.(nodeId, field, tenantId)
    const cached = stateHistory.get(makeStateKey(tenantId, nodeId, field))
    return ext !== undefined ? { value: ext, atMs: cached?.atMs ?? 0 } : cached
  }

  const evaluateBounds = (
    rule: PhysicalBoundsRule,
    tenantId: string,
    nodeId: string,
    params: unknown,
    recordRateLimit: boolean,
  ): GuardDecision => {
    const deepErr = inspectParamsDeep(params, 'params', 0, new Set<object>())
    if (deepErr) return deny(deepErr)
    if (params !== undefined && !isPlainObject(params)) return deny('PHYSICAL_BOUNDS_EXCEEDED: params must be an object')
    const obj: Record<string, unknown> = isPlainObject(params) ? params : {}
    const nowMs = now()

    if (rule.commandTtlMs !== undefined && Object.prototype.hasOwnProperty.call(obj, 'issuedAtMs') && obj.issuedAtMs !== undefined) {
      if (!isFiniteNum(obj.issuedAtMs)) return deny('PHYSICAL_BOUNDS_EXCEEDED: issuedAtMs must be a finite number')
      const ageMs = nowMs - obj.issuedAtMs
      if (ageMs > rule.commandTtlMs) {
        return deny(`PHYSICAL_COMMAND_EXPIRED: command age ${Math.round(ageMs)}ms exceeds TTL ${rule.commandTtlMs}ms`)
      }
      if (obj.issuedAtMs - nowMs > Math.max(rule.commandTtlMs, MAX_FUTURE_SKEW_MS)) {
        return deny('PHYSICAL_COMMAND_EXPIRED: issuedAtMs is too far in the future')
      }
    }

    for (const field of rule.requiredFields ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === undefined || obj[field] === null) {
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: missing required field "${field}"`)
      }
    }

    for (const [field, [min, max]] of Object.entries(rule.numericRanges ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === undefined) continue
      const val = obj[field]
      if (!isFiniteNum(val)) return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}" must be a finite number`)
      if (val < min || val > max) return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}"=${val} outside [${min}, ${max}]`)
    }

    for (const [field, ranges] of Object.entries(rule.arrayElementRanges ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === undefined) continue
      const val = obj[field]
      if (!Array.isArray(val) || val.length !== ranges.length) {
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}" must be a numeric array of length ${ranges.length}`)
      }
      for (let i = 0; i < ranges.length; i += 1) {
        const elem = val[i]
        const [min, max] = ranges[i]!
        if (!isFiniteNum(elem)) return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}[${i}]" must be a finite number`)
        if (elem < min || elem > max) return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}[${i}]"=${elem} outside [${min}, ${max}]`)
      }
    }

    let maxDisp = 0
    let latestPrevAtMs = 0
    if (rule.workspaceEnvelope) {
      const coordSrc = isPlainObject(obj.pose) ? obj.pose : isPlainObject(obj.position) ? obj.position : obj
      const coords: Record<'x' | 'y' | 'z', number> = { x: 0, y: 0, z: 0 }
      for (const axis of ['x', 'y', 'z'] as const) {
        const val = coordSrc[axis]
        if (!isFiniteNum(val)) return deny(`PHYSICAL_BOUNDS_EXCEEDED: workspace "${axis}" must be a finite number`)
        const [min, max] = rule.workspaceEnvelope[axis]
        if (val < min || val > max) return deny(`PHYSICAL_BOUNDS_EXCEEDED: workspace "${axis}"=${val} outside [${min}, ${max}]`)
        coords[axis] = val
      }
      const [px, py, pz] = ['x', 'y', 'z'].map((a) => getPreviousState(tenantId, nodeId, a))
      if (px && typeof px.value === 'number' && py && typeof py.value === 'number' && pz && typeof pz.value === 'number') {
        maxDisp = Math.hypot(coords.x - px.value, coords.y - py.value, coords.z - pz.value)
        latestPrevAtMs = Math.max(latestPrevAtMs, px.atMs, py.atMs, pz.atMs)
      }
    }

    for (const [field, maxDelta] of Object.entries(rule.maxDeltaPerCall ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === undefined) continue
      const prev = getPreviousState(tenantId, nodeId, field)
      if (!prev) continue
      const nextVal = obj[field]
      if (typeof nextVal !== 'number' && !Array.isArray(nextVal)) {
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: invalid delta target "${field}"`)
      }
      const delta = computeDisplacement(prev.value, nextVal as number | readonly number[])
      if (delta === undefined) return deny(`PHYSICAL_BOUNDS_EXCEEDED: incompatible shape for "${field}"`)
      if (delta > maxDelta) return deny(`PHYSICAL_BOUNDS_EXCEEDED: delta for "${field}" (${delta.toFixed(3)}) exceeds ${maxDelta}`)
      if (delta > maxDisp) maxDisp = delta
      if (prev.atMs > latestPrevAtMs) latestPrevAtMs = prev.atMs
    }

    if (rule.maxVelocityPerSec !== undefined) {
      for (const k of ['velocityPerSec', 'velocity', 'maxVelocityPerSec'] as const) {
        if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
          const v = obj[k]
          if (!isFiniteNum(v) || v < 0 || v > rule.maxVelocityPerSec) {
            return deny(`PHYSICAL_BOUNDS_EXCEEDED: ${k}=${String(v)} exceeds maxVelocityPerSec (${rule.maxVelocityPerSec})`)
          }
        }
      }
    }
    if (rule.maxAccelPerSec2 !== undefined) {
      for (const k of ['accelPerSec2', 'acceleration', 'accel'] as const) {
        if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
          const a = obj[k]
          if (!isFiniteNum(a) || a < 0 || a > rule.maxAccelPerSec2) {
            return deny(`PHYSICAL_BOUNDS_EXCEEDED: ${k}=${String(a)} exceeds maxAccelPerSec2 (${rule.maxAccelPerSec2})`)
          }
        }
      }
    }

    if (rule.maxVelocityPerSec !== undefined || rule.maxAccelPerSec2 !== undefined) {
      let dtSec: number | undefined
      if (Object.prototype.hasOwnProperty.call(obj, 'durationMs') && obj.durationMs !== undefined) {
        if (!isFiniteNum(obj.durationMs) || obj.durationMs <= 0) {
          return deny('PHYSICAL_BOUNDS_EXCEEDED: durationMs must be a positive finite number')
        }
        dtSec = obj.durationMs / 1000
      } else if (latestPrevAtMs > 0) {
        if (nowMs <= latestPrevAtMs) {
          if (maxDisp > 0) {
            return deny('PHYSICAL_BOUNDS_EXCEEDED: zero or non-positive elapsed time for non-zero displacement')
          }
        } else {
          dtSec = (nowMs - latestPrevAtMs) / 1000
        }
      }
      if (maxDisp > 0 && dtSec !== undefined && dtSec > 0) {
        const impliedVel = maxDisp / dtSec
        if (rule.maxVelocityPerSec !== undefined && impliedVel > rule.maxVelocityPerSec) {
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: implied velocity ${impliedVel.toFixed(2)}/s exceeds maxVelocityPerSec (${rule.maxVelocityPerSec})`)
        }
        const velKey = makeRuleKey(tenantId, nodeId, rule.method)
        const impliedAccel = Math.abs(impliedVel - (lastVelocities.get(velKey) ?? 0)) / dtSec
        if (rule.maxAccelPerSec2 !== undefined && impliedAccel > rule.maxAccelPerSec2) {
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: implied acceleration ${impliedAccel.toFixed(2)}/s^2 exceeds maxAccelPerSec2 (${rule.maxAccelPerSec2})`)
        }
        if (recordRateLimit) lastVelocities.set(velKey, impliedVel)
      }
    }

    if (rule.rateLimit) {
      const { maxCalls, windowMs } = rule.rateLimit
      const rKey = makeRuleKey(tenantId, nodeId, rule.method)
      const windowArr = rateWindows.get(rKey) ?? []
      const cutoff = nowMs - windowMs
      while (windowArr.length > 0 && windowArr[0]! <= cutoff) windowArr.shift()
      if (windowArr.length >= maxCalls) {
        rateWindows.set(rKey, windowArr)
        return deny(`PHYSICAL_RATE_LIMITED: exceeded ${maxCalls} calls per ${windowMs}ms for ${nodeId}.${rule.method}`)
      }
      if (recordRateLimit) {
        windowArr.push(nowMs)
        rateWindows.set(rKey, windowArr)
      }
    }

    return { kind: 'abstain' }
  }

  const resolveContext = (req: GuardContext) => {
    const method = req.capability?.id ?? (req.action.startsWith('rpc:') ? req.action.slice(4) : req.action)
    const sideEffects = req.sideEffects ?? req.capability?.sideEffects ?? 'unknown'
    const tenantId = normalizeTenantId(req.targetTenantId ?? req.principal.tenantId)
    const nodeId = req.targetNodeId ?? ''
    const rule = nodeId ? ruleMap.get(makeRuleKey(tenantId, nodeId, method)) : undefined
    return { method, sideEffects, tenantId, nodeId, rule }
  }

  const evaluateSync = (req: GuardContext, opts?: { recordRateLimit?: boolean }): GuardDecision => {
    if (req.phase !== 'post-lookup') return { kind: 'abstain' }
    const { method, sideEffects, tenantId, nodeId, rule } = resolveContext(req)
    if (ESTOP_EXEMPT_METHODS.has(method)) return { kind: 'abstain' }
    if (!req.action.startsWith('rpc:') && sideEffects !== 'physical') return { kind: 'abstain' }
    if ((sideEffects === 'none' || sideEffects === 'read' || sideEffects === 'write') && !rule) return { kind: 'abstain' }

    const latched = getLatchedEntry({ tenantId, nodeId: nodeId || undefined })
    if (latched) return deny(`ESTOP_LATCHED: ${latched.reason}`)
    if (!rule) {
      return sideEffects === 'physical' || sideEffects === 'unknown'
        ? deny(`PHYSICAL_RULE_UNCONFIGURED: no physical safety rule configured for ${nodeId || 'unknown'}.${method}`)
        : { kind: 'abstain' }
    }
    return evaluateBounds(rule, tenantId, nodeId, req.params, opts?.recordRateLimit !== false)
  }

  const guard: MonotonicGuard = async (req: GuardContext): Promise<GuardDecision> => {
    if (req.phase !== 'post-lookup') return { kind: 'abstain' }
    const { method, sideEffects, tenantId, nodeId, rule } = resolveContext(req)
    if (ESTOP_EXEMPT_METHODS.has(method)) return { kind: 'abstain' }
    if (!req.action.startsWith('rpc:') && sideEffects !== 'physical') return { kind: 'abstain' }
    if ((sideEffects === 'none' || sideEffects === 'read' || sideEffects === 'write') && !rule) return { kind: 'abstain' }

    if (config.estopStore) {
      try {
        for (const sc of [undefined, { tenantId }, ...(nodeId ? [{ tenantId, nodeId }] : [])]) {
          if (await config.estopStore.isLatched(sc)) return deny('ESTOP_LATCHED: persisted E-Stop is active')
        }
      } catch {
        return deny('ESTOP_LATCHED: durable E-Stop store unavailable (fail-closed)')
      }
    }
    return evaluateSync(req, { recordRateLimit: true })
  }
  guard.phase = 'post-lookup'

  return {
    guard,
    get policyVersion() { return policyVersion },
    triggerEstop,
    resetEstop,
    isEstopLatched,
    syncFromStore,
    recordConfirmedState,
    setRules(rules: readonly PhysicalBoundsRule[]) {
      loadRules(rules)
      policyVersion += 1
    },
    evaluateSync,
  }
}
