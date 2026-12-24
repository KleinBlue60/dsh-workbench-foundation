/**
 * Fail-closed access control & monotonic security guards (aligned with DSH dsh-api-remote-access).
 */

import type { CapabilityDescriptor, TrustTier } from './capability.js'

export type AccessAction =
  | `rpc:${string}`
  | `state:${string}`
  | `event:${string}`
  | `stream:${string}`

export const DEFAULT_TENANT_ID = 'default' as const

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

export type GuardDecision =
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'abstain' }

export interface GuardContext {
  principal: AccessPrincipal
  action: AccessAction
  targetNodeId?: string
  /** Target resource tenant scope when checking cross-tenant isolation. */
  targetTenantId?: string
  params?: unknown
}

export type MonotonicGuard = (req: GuardContext) => GuardDecision | Promise<GuardDecision>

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

/**
 * Evaluates static fail-closed access policy for a principal and action.
 * - `owner-inproc`: allowed by static policy (still subject to monotonic guards).
 * - `isolated-proc` / `remote-node`: strictly fail-closed (`deny: 'no-allow'`) unless explicitly matched.
 */
export function evaluateAccess(
  policy: AccessPolicy | undefined,
  principal: AccessPrincipal,
  action: AccessAction,
): AccessDecision {
  if (principal.trustTier === 'owner-inproc') {
    return { kind: 'allow' }
  }

  if (!policy || !Array.isArray(policy.rules)) {
    return { kind: 'deny', reason: 'no-allow' }
  }

  const allowWildcardAll = Boolean(policy.allowWildcardAll)
  const principalTenant = normalizeTenantId(principal.tenantId)
  for (const rule of policy.rules) {
    if (rule.nodeId !== principal.nodeId) continue
    if (normalizeTenantId(rule.tenantId) !== principalTenant) continue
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
 */
export function isAgentToolAllowed(
  policy: AccessPolicy | undefined,
  nodeId: string,
  cap: CapabilityDescriptor,
  tenantId?: string,
): boolean {
  if (cap.kind !== 'command' || cap.exposeToAgent !== true) {
    return false
  }
  if (!policy || !Array.isArray(policy.rules)) {
    return false
  }

  const allowWildcardAll = Boolean(policy.allowWildcardAll)
  const targetTenant = normalizeTenantId(tenantId)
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
 * Monotonic guard enforcing strict tenant isolation.
 * Un-scoped `owner-inproc` callers abstain; any tenant mismatch is hard-denied.
 */
export function createTenantIsolationGuard(): MonotonicGuard {
  return (req: GuardContext): GuardDecision => {
    if (req.targetTenantId === undefined) {
      return { kind: 'abstain' }
    }
    if (req.principal.trustTier === 'owner-inproc' && req.principal.tenantId === undefined) {
      return { kind: 'abstain' }
    }
    if (normalizeTenantId(req.principal.tenantId) !== normalizeTenantId(req.targetTenantId)) {
      return { kind: 'deny', reason: 'cross-tenant-forbidden' }
    }
    return { kind: 'abstain' }
  }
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
    const decision = await guard(req)
    if (decision.kind === 'deny') {
      return { kind: 'deny', reason: decision.reason }
    }
  }
  return { kind: 'allow' }
}
