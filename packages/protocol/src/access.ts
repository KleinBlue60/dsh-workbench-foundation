/**
 * Fail-closed access control & monotonic security guards (aligned with DSH dsh-api-remote-access).
 */

import type { CapabilityDescriptor, TrustTier } from './capability.js'

export type AccessAction =
  | `rpc:${string}`
  | `state:${string}`
  | `event:${string}`
  | `stream:${string}`

export interface AccessRule {
  nodeId: string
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
  for (const rule of policy.rules) {
    if (rule.nodeId !== principal.nodeId) continue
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
): boolean {
  if (cap.kind !== 'command' || cap.exposeToAgent !== true) {
    return false
  }
  if (!policy || !Array.isArray(policy.rules)) {
    return false
  }

  const allowWildcardAll = Boolean(policy.allowWildcardAll)
  for (const rule of policy.rules) {
    if (rule.nodeId !== nodeId) continue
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
