import { normalizeTenantId } from '@workbench/protocol'

const KEY_SEP = '\u0000'

export function makeScopedNodeKey(tenantId: string | undefined, nodeId: string): string {
  return `${normalizeTenantId(tenantId)}${KEY_SEP}${nodeId}`
}

export function makeScopedStateKey(
  tenantId: string | undefined,
  nodeId: string,
  key: string,
): string {
  return `${normalizeTenantId(tenantId)}${KEY_SEP}${nodeId}${KEY_SEP}${key}`
}

export function makeScopedChannelKey(tenantId: string | undefined, channelId: string): string {
  return `${normalizeTenantId(tenantId)}${KEY_SEP}${channelId}`
}

/**
 * Checks whether a claimed `manifest.nodeId` is allowed for an authenticated peer.
 * When `allowedNodeIds` is omitted, any valid nodeId is allowed within the peer's tenant.
 */
export function isNodeIdAllowedForPeer(
  nodeId: string,
  allowedNodeIds?: readonly string[],
): boolean {
  if (allowedNodeIds === undefined) return true
  return allowedNodeIds.includes(nodeId)
}
