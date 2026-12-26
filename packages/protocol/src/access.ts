/**
 * Fail-closed access control & monotonic security guards (aligned with DSH dsh-api-remote-access).
 */

import type { CapabilityDescriptor, CapabilitySideEffects, TrustTier } from './capability.js'

export type AccessAction =
  | `rpc:${string}`
  | `state:${string}`
  | `event:${string}`
  | `stream:${string}`

export const DEFAULT_TENANT_ID = 'default' as const

const KEY_SEP = '\u0000'
const ANY_TARGET_TAG = 'A'

/**
 * Normalizes a tenant identifier. Missing or blank values map to `DEFAULT_TENANT_ID`.
 * Rejects NUL bytes and ASCII control characters to prevent scoped key injection.
 */
export function normalizeTenantId(tenantId?: string): string {
  if (tenantId === undefined) return DEFAULT_TENANT_ID
  const trimmed = tenantId.trim()
  if (trimmed.length === 0) return DEFAULT_TENANT_ID
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      throw new Error('INVALID_TENANT_ID: tenantId must not contain control characters')
    }
  }
  return trimmed
}

export interface AccessRule {
  nodeId: string
  /** Optional tenant scope for this rule (defaults to `DEFAULT_TENANT_ID`). */
  tenantId?: string
  /** Optional target node restriction; when set, this rule only matches calls targeting that nodeId. */
  targetNodeId?: string
  /**
   * Explicit allowed actions. Supports exact match (e.g. "rpc:demo.echo")
   * or single trailing segment wildcard ("rpc:demo.*", "rpc:demo/*").
   * Bare "*" is rejected by default unless allowWildcardAll is true.
   */
  allowActions: readonly string[]
  /** Explicit allowlist for projecting node commands as LLM-callable tools. */
  allowAgentTools?: readonly string[]
}

export interface AccessPolicy {
  rules: readonly AccessRule[]
  /** Rejects bare "*" in rules unless explicitly enabled (default false). */
  allowWildcardAll?: boolean
}

export interface CompiledAccessPolicy {
  readonly __compiled: true
  readonly policy: AccessPolicy
  readonly allowWildcardAll: boolean
  readonly exactActions: Set<string>
  readonly prefixWildcards: Set<string>
  readonly wildcardAllActions: Set<string>
  readonly exactAgentTools: Set<string>
  readonly prefixAgentTools: Set<string>
  readonly wildcardAllAgentTools: Set<string>
}

export interface AccessPrincipal {
  nodeId: string
  trustTier: TrustTier
  /** Optional tenant scope bound by the gateway (defaults to `DEFAULT_TENANT_ID`). */
  tenantId?: string
  /** Cryptographically verified peer EndpointId when connected via iroh. */
  peerEndpointId?: string
}

export type AccessDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }

export type GuardPhase = 'pre-lookup' | 'post-lookup'

export type GuardDecision =
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'abstain' }

export interface GuardContext {
  /** Guard execution phase; bus runs pre-lookup before manifest lookup and post-lookup before dispatch. */
  phase?: GuardPhase
  principal: AccessPrincipal
  action: AccessAction
  targetNodeId?: string
  /** Target resource tenant scope when checking cross-tenant isolation. */
  targetTenantId?: string
  /** Populated in post-lookup phase; undeclared sideEffects maps to 'unknown'. */
  sideEffects?: CapabilitySideEffects | 'unknown'
  /** Populated in post-lookup phase with a read-only capability descriptor. */
  capability?: Readonly<CapabilityDescriptor>
  params?: unknown
}

export type MonotonicGuard = ((req: GuardContext) => GuardDecision | Promise<GuardDecision>) & {
  /** Optional phase affinity when registered on DeviceCapabilityBus without explicit phase option. */
  phase?: GuardPhase | 'both'
}

/**
 * Extracts the unique single-segment trailing wildcard prefix (`foo.` or `foo/`) for a candidate string.
 * Returns `undefined` when no single-segment trailing wildcard pattern can match the candidate.
 */
function extractSingleSegmentPrefix(candidate: string): string | undefined {
  if (!candidate) return undefined
  const sepIdx = Math.max(candidate.lastIndexOf('.'), candidate.lastIndexOf('/'))
  if (sepIdx < 0 || sepIdx >= candidate.length - 1) return undefined
  return candidate.slice(0, sepIdx + 1)
}

function makeActionScopePrefix(tenant: string, nodeId: string, targetNodeId?: string): string {
  const targetTag = targetNodeId !== undefined ? `T:${targetNodeId}` : ANY_TARGET_TAG
  return `${tenant}${KEY_SEP}${nodeId}${KEY_SEP}${targetTag}`
}

function makeAgentToolScopePrefix(tenant: string, nodeId: string): string {
  return `${tenant}${KEY_SEP}${nodeId}`
}

function isCompiledPolicy(
  policy: AccessPolicy | CompiledAccessPolicy | undefined,
): policy is CompiledAccessPolicy {
  return Boolean(policy && '__compiled' in policy && policy.__compiled === true)
}

/**
 * Pre-compiles an AccessPolicy into O(1) hash-set lookup tables for exact matches
 * and single-segment trailing wildcards (`.*` / `/*`).
 */
export function compileAccessPolicy(policy: AccessPolicy | undefined): CompiledAccessPolicy {
  const normalizedPolicy: AccessPolicy = policy ?? { rules: [] }
  const allowWildcardAll = Boolean(normalizedPolicy.allowWildcardAll)
  const exactActions = new Set<string>()
  const prefixWildcards = new Set<string>()
  const wildcardAllActions = new Set<string>()
  const exactAgentTools = new Set<string>()
  const prefixAgentTools = new Set<string>()
  const wildcardAllAgentTools = new Set<string>()

  if (Array.isArray(normalizedPolicy.rules)) {
    for (const rule of normalizedPolicy.rules) {
      const tenant = normalizeTenantId(rule.tenantId)
      const actionScope = makeActionScopePrefix(tenant, rule.nodeId, rule.targetNodeId)

      if (Array.isArray(rule.allowActions)) {
        for (const pat of rule.allowActions) {
          if (!pat) continue
          if (pat === '*') {
            if (allowWildcardAll) wildcardAllActions.add(actionScope)
            continue
          }
          if (pat.endsWith('.*') || pat.endsWith('/*')) {
            prefixWildcards.add(`${actionScope}${KEY_SEP}${pat.slice(0, -1)}`)
          } else {
            exactActions.add(`${actionScope}${KEY_SEP}${pat}`)
          }
        }
      }

      if (Array.isArray(rule.allowAgentTools)) {
        const toolScope = makeAgentToolScopePrefix(tenant, rule.nodeId)
        for (const pat of rule.allowAgentTools) {
          if (!pat) continue
          if (pat === '*') {
            if (allowWildcardAll) wildcardAllAgentTools.add(toolScope)
            continue
          }
          if (pat.endsWith('.*') || pat.endsWith('/*')) {
            prefixAgentTools.add(`${toolScope}${KEY_SEP}${pat.slice(0, -1)}`)
          } else {
            exactAgentTools.add(`${toolScope}${KEY_SEP}${pat}`)
          }
        }
      }
    }
  }

  return {
    __compiled: true,
    policy: normalizedPolicy,
    allowWildcardAll,
    exactActions,
    prefixWildcards,
    wildcardAllActions,
    exactAgentTools,
    prefixAgentTools,
    wildcardAllAgentTools,
  }
}

/**
 * Matches an action pattern against an explicit pattern.
 * Only exact matches or single trailing `.*` / `/*` prefix matches are allowed by default.
 */
export function matchActionPattern(
  pattern: string,
  candidate: string,
  allowWildcardAll = false,
): boolean {
  if (!pattern || !candidate) return false
  if (pattern === '*') return allowWildcardAll
  if (pattern === candidate) return true

  if (pattern.endsWith('.*') || pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1)
    if (!candidate.startsWith(prefix)) return false
    const rest = candidate.slice(prefix.length)
    // Single trailing segment: must not be empty and must not contain further '.' or '/'
    return rest.length > 0 && !rest.includes('.') && !rest.includes('/')
  }

  return false
}

function matchesCompiledActionScope(
  compiled: CompiledAccessPolicy,
  scope: string,
  action: string,
  prefix: string | undefined,
): boolean {
  if (compiled.allowWildcardAll && compiled.wildcardAllActions.has(scope)) {
    return true
  }
  if (compiled.exactActions.has(`${scope}${KEY_SEP}${action}`)) {
    return true
  }
  if (prefix !== undefined && compiled.prefixWildcards.has(`${scope}${KEY_SEP}${prefix}`)) {
    return true
  }
  return false
}

/**
 * Evaluates static fail-closed access policy for a principal and action.
 * - `owner-inproc`: allowed by static policy (still subject to monotonic guards).
 * - `isolated-proc` / `remote-node`: strictly fail-closed (`deny: 'no-allow'`) unless explicitly matched.
 * Supports both plain `AccessPolicy` and O(1) `CompiledAccessPolicy`.
 */
export function evaluateAccess(
  policy: AccessPolicy | CompiledAccessPolicy | undefined,
  principal: AccessPrincipal,
  action: AccessAction,
  targetNodeId?: string,
): AccessDecision {
  if (principal.trustTier === 'owner-inproc') {
    return { kind: 'allow' }
  }

  if (!policy) {
    return { kind: 'deny', reason: 'no-allow' }
  }

  const principalTenant = normalizeTenantId(principal.tenantId)

  if (isCompiledPolicy(policy)) {
    const prefix = extractSingleSegmentPrefix(action)
    const anyScope = makeActionScopePrefix(principalTenant, principal.nodeId, undefined)
    if (matchesCompiledActionScope(policy, anyScope, action, prefix)) {
      return { kind: 'allow' }
    }
    if (targetNodeId !== undefined) {
      const targetScope = makeActionScopePrefix(principalTenant, principal.nodeId, targetNodeId)
      if (matchesCompiledActionScope(policy, targetScope, action, prefix)) {
        return { kind: 'allow' }
      }
    }
    return { kind: 'deny', reason: 'no-allow' }
  }

  if (!Array.isArray(policy.rules)) {
    return { kind: 'deny', reason: 'no-allow' }
  }

  const allowWildcardAll = Boolean(policy.allowWildcardAll)
  for (const rule of policy.rules) {
    if (rule.nodeId !== principal.nodeId) continue
    if (normalizeTenantId(rule.tenantId) !== principalTenant) continue
    if (rule.targetNodeId !== undefined && rule.targetNodeId !== targetNodeId) continue
    for (const pat of rule.allowActions) {
      if (matchActionPattern(pat, action, allowWildcardAll)) {
        return { kind: 'allow' }
      }
    }
  }

  return { kind: 'deny', reason: 'no-allow' }
}

/**
 * Determines whether a command capability may be projected to an LLM agent.
 * Requires BOTH capability opt-in (`exposeToAgent === true`) AND explicit `allowAgentTools` match.
 * Supports both plain `AccessPolicy` and O(1) `CompiledAccessPolicy`.
 */
export function isAgentToolAllowed(
  policy: AccessPolicy | CompiledAccessPolicy | undefined,
  nodeId: string,
  cap: CapabilityDescriptor,
  tenantId?: string,
): boolean {
  if (cap.kind !== 'command' || cap.exposeToAgent !== true) {
    return false
  }
  if (!policy) {
    return false
  }

  const targetTenant = normalizeTenantId(tenantId)

  if (isCompiledPolicy(policy)) {
    const scope = makeAgentToolScopePrefix(targetTenant, nodeId)
    if (policy.allowWildcardAll && policy.wildcardAllAgentTools.has(scope)) {
      return true
    }
    if (policy.exactAgentTools.has(`${scope}${KEY_SEP}${cap.id}`)) {
      return true
    }
    const prefix = extractSingleSegmentPrefix(cap.id)
    if (prefix !== undefined && policy.prefixAgentTools.has(`${scope}${KEY_SEP}${prefix}`)) {
      return true
    }
    return false
  }

  if (!Array.isArray(policy.rules)) {
    return false
  }

  const allowWildcardAll = Boolean(policy.allowWildcardAll)
  for (const rule of policy.rules) {
    if (rule.nodeId !== nodeId) continue
    if (normalizeTenantId(rule.tenantId) !== targetTenant) continue
    if (!Array.isArray(rule.allowAgentTools)) continue
    for (const pat of rule.allowAgentTools) {
      if (matchActionPattern(pat, cap.id, allowWildcardAll)) {
        return true
      }
    }
  }
  return false
}

/**
 * Monotonic guard enforcing strict fail-closed tenant isolation.
 * Only unscoped `owner-inproc` callers abstain across tenants; missing `targetTenantId`
 * or any tenant mismatch is hard-denied.
 */
export function createTenantIsolationGuard(): MonotonicGuard {
  const guard: MonotonicGuard = (req: GuardContext): GuardDecision => {
    if (req.principal.trustTier === 'owner-inproc' && req.principal.tenantId === undefined) {
      return { kind: 'abstain' }
    }
    if (req.targetTenantId === undefined) {
      return { kind: 'deny', reason: 'cross-tenant-forbidden' }
    }
    try {
      if (normalizeTenantId(req.principal.tenantId) !== normalizeTenantId(req.targetTenantId)) {
        return { kind: 'deny', reason: 'cross-tenant-forbidden' }
      }
    } catch {
      return { kind: 'deny', reason: 'cross-tenant-forbidden' }
    }
    return { kind: 'abstain' }
  }
  guard.phase = 'both'
  return guard
}

/**
 * Runs monotonic security guards in registration order.
 * Any `'deny'` immediately short-circuits and cannot be overridden by later guards.
 */
export async function runMonotonicGuards(
  guards: readonly MonotonicGuard[],
  req: GuardContext,
): Promise<AccessDecision> {
  for (const guard of guards) {
    if (
      req.phase !== undefined &&
      guard.phase !== undefined &&
      guard.phase !== 'both' &&
      guard.phase !== req.phase
    ) {
      continue
    }
    const decision = await guard(req)
    if (decision.kind === 'deny') {
      return { kind: 'deny', reason: decision.reason }
    }
  }
  return { kind: 'allow' }
}
