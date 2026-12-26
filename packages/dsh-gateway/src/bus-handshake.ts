import {
  PROTOCOL_VERSION,
  normalizeTenantId,
  validateNodeManifest,
  type NodeManifest,
  type TransportChannel,
  type TrustTier,
  type WireFrame,
} from '@workbench/protocol'
import {
  cloneReadonlyManifest,
  indexManifestCapabilities,
  type BusNodeRecord,
} from './bus-state-events.js'
import { isNodeIdAllowedForPeer, makeScopedNodeKey } from './tenant-scope.js'

export interface AttachTransportOptions {
  expectedTrustTier: Exclude<TrustTier, 'owner-inproc'>
  handshakeTimeoutMs?: number
  tenantId?: string
  peerEndpointId?: string
  allowedNodeIds?: readonly string[]
}

export interface AttachedNodeRecord extends BusNodeRecord {
  connectedAt: number
  unsubFrame?: () => void
  unsubClose?: () => void
}

export interface HandshakeHostDeps {
  hasNode(nodeKey: string): boolean
  registerAttachedNode(nodeKey: string, entry: AttachedNodeRecord): void
  removeAttachedNode(nodeKey: string, entry: AttachedNodeRecord, reason?: string): void
  handleNodeFrame(entry: AttachedNodeRecord, frame: WireFrame): Promise<void>
}

async function rejectHelloFrame(
  transport: TransportChannel,
  code: string,
  message: string,
): Promise<void> {
  try {
    await transport.send(
      {
        type: 'hello:ack',
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: { code, message },
      },
      { priority: 'control' },
    )
  } catch {
    // Ignore send errors on failed handshake
  } finally {
    await transport.close().catch(() => {})
  }
}

/**
 * Performs the initial `hello` / `hello:ack` handshake for a remote or isolated-proc
 * TransportChannel, enforcing trust tier, allowedNodeIds, and tenant-scoped nodeId uniqueness.
 */
export function attachTransportWithHandshake(
  transport: TransportChannel,
  options: AttachTransportOptions,
  host: HandshakeHostDeps,
): Promise<NodeManifest> {
  const timeoutMs = options.handshakeTimeoutMs ?? 10_000
  const tenantId = normalizeTenantId(options.tenantId)

  return new Promise<NodeManifest>((resolve, reject) => {
    let settled = false
    let attachedEntry: AttachedNodeRecord | undefined
    let attachedNodeKey = ''

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      unsubFrame()
      unsubClose()
      void transport.close().catch(() => {})
      reject(new Error('Handshake timed out waiting for hello frame'))
    }, timeoutMs)

    const unsubClose = transport.onClose((reason) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        unsubFrame()
        reject(new Error(`Transport closed before handshake: ${reason ?? 'unknown'}`))
        return
      }
      if (attachedEntry) {
        const closedEntry = attachedEntry
        attachedEntry = undefined
        unsubFrame()
        unsubClose()
        host.removeAttachedNode(attachedNodeKey, closedEntry, reason)
      }
    })

    const failHello = (code: string, message: string, errMsg: string) => {
      settled = true
      clearTimeout(timer)
      void rejectHelloFrame(transport, code, message)
      reject(new Error(errMsg))
    }

    const unsubFrame = transport.onFrame((frame) => {
      if (!settled) {
        if (frame.type !== 'hello') {
          failHello('PROTOCOL_ERROR', 'First frame must be hello', 'First frame must be hello')
          return
        }
        const check = validateNodeManifest(frame.manifest)
        if (!check.ok || !check.value) {
          const msg = check.error ?? 'Invalid manifest'
          failHello('INVALID_MANIFEST', msg, msg)
          return
        }
        const manifest = structuredClone(check.value)
        if (manifest.trustTier !== options.expectedTrustTier) {
          failHello(
            'TRUST_TIER_FORBIDDEN',
            `Transport "${transport.kind}" requires trustTier="${options.expectedTrustTier}", got "${manifest.trustTier}"`,
            `TRUST_TIER_FORBIDDEN: ${manifest.trustTier}`,
          )
          return
        }
        if (!isNodeIdAllowedForPeer(manifest.nodeId, options.allowedNodeIds)) {
          failHello(
            'NODE_ID_FORBIDDEN',
            `Node "${manifest.nodeId}" is not allowed for this peer`,
            `NODE_ID_FORBIDDEN: ${manifest.nodeId}`,
          )
          return
        }
        const nodeKey = makeScopedNodeKey(tenantId, manifest.nodeId)
        if (host.hasNode(nodeKey)) {
          failHello(
            'DUPLICATE_NODE_ID',
            `Node "${manifest.nodeId}" is already connected`,
            `DUPLICATE_NODE_ID: ${manifest.nodeId}`,
          )
          return
        }

        settled = true
        clearTimeout(timer)
        attachedNodeKey = nodeKey
        attachedEntry = {
          tenantId,
          manifest,
          principal: {
            nodeId: manifest.nodeId,
            trustTier: manifest.trustTier,
            tenantId,
            peerEndpointId: options.peerEndpointId,
          },
          transport,
          ...indexManifestCapabilities(manifest),
          connectedAt: Date.now(),
          unsubFrame,
          unsubClose,
          subscriptions: new Set(),
        }
        host.registerAttachedNode(nodeKey, attachedEntry)

        void transport
          .send(
            {
              type: 'hello:ack',
              ok: true,
              protocolVersion: PROTOCOL_VERSION,
              grantedCapabilities: manifest.provides.map((c) => c.id),
            },
            { priority: 'control' },
          )
          .then(() => resolve(cloneReadonlyManifest(manifest) as NodeManifest))
          .catch((err) => {
            const failedEntry = attachedEntry
            attachedEntry = undefined
            unsubFrame()
            unsubClose()
            if (failedEntry) {
              host.removeAttachedNode(nodeKey, failedEntry, 'hello-ack-failed')
            }
            void transport.close().catch(() => {})
            reject(err instanceof Error ? err : new Error(String(err)))
          })
        return
      }

      if (attachedEntry) {
        void host.handleNodeFrame(attachedEntry, frame).catch(() => {
          // Isolate per-frame async failures so the host process never crashes
        })
      }
    })
  })
}
