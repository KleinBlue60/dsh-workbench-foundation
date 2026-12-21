import { randomUUID } from 'node:crypto'
import {
  PROTOCOL_VERSION,
  evaluateAccess,
  runMonotonicGuards,
  validateNodeManifest,
  type AccessAction,
  type AccessPolicy,
  type AccessPrincipal,
  type CapabilityDescriptor,
  type MonotonicGuard,
  type NodeManifest,
  type StreamDataFrame,
  type SyncEventEnvelope,
  type TransportChannel,
  type TrustTier,
  type WireFrame,
} from '@workbench/protocol'

export type LocalCommandHandler = (params: unknown) => unknown | Promise<unknown>

export interface ConnectedNodeInfo {
  manifest: NodeManifest
  connectedAt: number
  transportKind: string
}

export interface StateRecord {
  nodeId: string
  key: string
  version: number
  data: unknown
  updatedAt: number
}

interface PendingBusRpc {
  targetNodeId: string
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ConnectedNodeEntry {
  manifest: NodeManifest
  principal: AccessPrincipal
  transport?: TransportChannel
  localHandlers?: Map<string, LocalCommandHandler>
  connectedAt: number
  unsubFrame?: () => void
  unsubClose?: () => void
  subscriptions: Set<string>
}

export interface AttachTransportOptions {
  expectedTrustTier: Exclude<TrustTier, 'owner-inproc'>
  handshakeTimeoutMs?: number
}

export interface DeviceCapabilityBusOptions {
  policy?: AccessPolicy
}

const OWNER_PRINCIPAL: AccessPrincipal = {
  nodeId: 'host-owner',
  trustTier: 'owner-inproc',
}

/**
 * Central device capability bus enforcing fail-closed access control,
 * monotonic security guards, ordered event deduplication, and 4-channel routing.
 */
export class DeviceCapabilityBus {
  private policy: AccessPolicy
  private readonly nodes = new Map<string, ConnectedNodeEntry>()
  private readonly guards: MonotonicGuard[] = []
  private readonly states = new Map<string, StateRecord>()
  private readonly channelLogs = new Map<string, SyncEventEnvelope[]>()
  private readonly channelIdempotency = new Map<string, Set<string>>()
  private readonly pendingRpcs = new Map<string, PendingBusRpc>()

  private readonly stateListeners = new Set<(record: StateRecord) => void>()
  private readonly eventListeners = new Set<(env: SyncEventEnvelope) => void>()
  private readonly streamListeners = new Set<(frame: StreamDataFrame, sourceNodeId: string) => void>()
  private readonly nodeListeners = new Set<() => void>()

  constructor(options: DeviceCapabilityBusOptions = {}) {
    this.policy = options.policy ?? { rules: [] }
  }

  getPolicy(): AccessPolicy {
    return this.policy
  }

  setPolicy(policy: AccessPolicy): void {
    this.policy = policy
  }

  addGuard(guard: MonotonicGuard): () => void {
    this.guards.push(guard)
    return () => {
      const idx = this.guards.indexOf(guard)
      if (idx !== -1) this.guards.splice(idx, 1)
    }
  }

  onState(listener: (record: StateRecord) => void): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  onEvent(listener: (env: SyncEventEnvelope) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onStream(listener: (frame: StreamDataFrame, sourceNodeId: string) => void): () => void {
    this.streamListeners.add(listener)
    return () => this.streamListeners.delete(listener)
  }

  onNodeChange(listener: () => void): () => void {
    this.nodeListeners.add(listener)
    return () => this.nodeListeners.delete(listener)
  }

  listNodes(): ConnectedNodeInfo[] {
    return Array.from(this.nodes.values()).map((entry) => ({
      manifest: entry.manifest,
      connectedAt: entry.connectedAt,
      transportKind: entry.transport?.kind ?? 'inproc',
    }))
  }

  getNodeManifest(nodeId: string): NodeManifest | undefined {
    return this.nodes.get(nodeId)?.manifest
  }

  findCapability(capId: string): Array<{ nodeId: string; capability: CapabilityDescriptor }> {
    const out: Array<{ nodeId: string; capability: CapabilityDescriptor }> = []
    for (const [nodeId, entry] of this.nodes) {
      for (const cap of entry.manifest.provides) {
        if (cap.id === capId) {
          out.push({ nodeId, capability: cap })
        }
      }
    }
    return out
  }

  getState(nodeId: string, key: string): StateRecord | undefined {
    return this.states.get(`${nodeId}:${key}`)
  }

  getChannelEvents(channelId: string, afterSeq = 0): SyncEventEnvelope[] {
    const log = this.channelLogs.get(channelId) ?? []
    return log.filter((env) => env.seq > afterSeq)
  }

  /**
   * Registers an explicit owner-trusted in-process atomic capability node.
   */
  registerLocalNode(
    manifest: NodeManifest,
    handlers: Record<string, LocalCommandHandler> = {},
  ): () => void {
    if (manifest.trustTier !== 'owner-inproc') {
      throw new Error('registerLocalNode requires trustTier === "owner-inproc"')
    }
    const validation = validateNodeManifest(manifest)
    if (!validation.ok) {
      throw new Error(`Invalid local node manifest: ${validation.error}`)
    }
    if (this.nodes.has(manifest.nodeId)) {
      throw new Error(`Duplicate nodeId: ${manifest.nodeId}`)
    }

    const entry: ConnectedNodeEntry = {
      manifest,
      principal: { nodeId: manifest.nodeId, trustTier: 'owner-inproc' },
      localHandlers: new Map(Object.entries(handlers)),
      connectedAt: Date.now(),
      subscriptions: new Set(),
    }
    this.nodes.set(manifest.nodeId, entry)
    this.emitNodeChange()

    return () => {
      if (this.nodes.get(manifest.nodeId) === entry) {
        this.nodes.delete(manifest.nodeId)
        this.emitNodeChange()
      }
    }
  }

  /**
   * Attaches a remote or isolated-proc TransportChannel, awaiting its hello handshake.
   */
  attachTransport(
    transport: TransportChannel,
    options: AttachTransportOptions,
  ): Promise<NodeManifest> {
    const timeoutMs = options.handshakeTimeoutMs ?? 10_000

    return new Promise<NodeManifest>((resolve, reject) => {
      let settled = false
      let attachedEntry: ConnectedNodeEntry | undefined

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          unsubFrame()
          unsubClose()
          void transport.close()
          reject(new Error('Handshake timed out waiting for hello frame'))
        }
      }, timeoutMs)

      const unsubClose = transport.onClose((reason) => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          unsubFrame()
          reject(new Error(`Transport closed before handshake: ${reason ?? 'unknown'}`))
          return
        }
        if (attachedEntry && this.nodes.get(attachedEntry.manifest.nodeId) === attachedEntry) {
          this.nodes.delete(attachedEntry.manifest.nodeId)
          this.emitNodeChange()
        }
      })

      const unsubFrame = transport.onFrame((frame) => {
        if (!settled) {
          if (frame.type !== 'hello') {
            settled = true
            clearTimeout(timer)
            void this.rejectHello(transport, 'PROTOCOL_ERROR', 'First frame must be hello')
            reject(new Error('First frame must be hello'))
            return
          }

          const check = validateNodeManifest(frame.manifest)
          if (!check.ok || !check.value) {
            settled = true
            clearTimeout(timer)
            void this.rejectHello(transport, 'INVALID_MANIFEST', check.error ?? 'Invalid manifest')
            reject(new Error(check.error ?? 'Invalid manifest'))
            return
          }

          const manifest = check.value
          if (manifest.trustTier !== options.expectedTrustTier) {
            settled = true
            clearTimeout(timer)
            void this.rejectHello(
              transport,
              'TRUST_TIER_FORBIDDEN',
              `Transport "${transport.kind}" requires trustTier="${options.expectedTrustTier}", got "${manifest.trustTier}"`,
            )
            reject(new Error(`TRUST_TIER_FORBIDDEN: ${manifest.trustTier}`))
            return
          }

          if (this.nodes.has(manifest.nodeId)) {
            settled = true
            clearTimeout(timer)
            void this.rejectHello(
              transport,
              'DUPLICATE_NODE_ID',
              `Node "${manifest.nodeId}" is already connected`,
            )
            reject(new Error(`DUPLICATE_NODE_ID: ${manifest.nodeId}`))
            return
          }

          settled = true
          clearTimeout(timer)

          attachedEntry = {
            manifest,
            principal: { nodeId: manifest.nodeId, trustTier: manifest.trustTier },
            transport,
            connectedAt: Date.now(),
            unsubFrame,
            unsubClose,
            subscriptions: new Set(),
          }
          this.nodes.set(manifest.nodeId, attachedEntry)
          this.emitNodeChange()

          void transport
            .send({
              type: 'hello:ack',
              ok: true,
              protocolVersion: PROTOCOL_VERSION,
              grantedCapabilities: manifest.provides.map((c) => c.id),
            })
            .then(() => resolve(manifest))
            .catch((err) => {
              this.nodes.delete(manifest.nodeId)
              this.emitNodeChange()
              reject(err instanceof Error ? err : new Error(String(err)))
            })
          return
        }

        if (attachedEntry) {
          void this.handleNodeFrame(attachedEntry, frame)
        }
      })
    })
  }

  private async rejectHello(
    transport: TransportChannel,
    code: string,
    message: string,
  ): Promise<void> {
    try {
      await transport.send({
        type: 'hello:ack',
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: { code, message },
      })
    } catch {
      // Ignore send errors on failed handshake
    } finally {
      await transport.close().catch(() => {})
    }
  }

  private async checkAuthorization(
    principal: AccessPrincipal,
    action: AccessAction,
    targetNodeId?: string,
    params?: unknown,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const staticDecision = evaluateAccess(this.policy, principal, action)
    if (staticDecision.kind === 'deny') {
      return { ok: false, reason: staticDecision.reason }
    }
    const guardDecision = await runMonotonicGuards(this.guards, {
      principal,
      action,
      targetNodeId,
      params,
    })
    if (guardDecision.kind === 'deny') {
      return { ok: false, reason: guardDecision.reason }
    }
    return { ok: true }
  }

  private async handleNodeFrame(entry: ConnectedNodeEntry, frame: WireFrame): Promise<void> {
    const transport = entry.transport
    if (!transport) return

    switch (frame.type) {
      case 'ping': {
        await transport.send({ type: 'pong', ts: frame.ts }).catch(() => {})
        break
      }
      case 'rpc:res': {
        const pending = this.pendingRpcs.get(frame.id)
        if (!pending) return
        if (pending.targetNodeId !== entry.manifest.nodeId) return
        this.pendingRpcs.delete(frame.id)
        clearTimeout(pending.timer)
        if (frame.ok) pending.resolve(frame.data)
        else {
          pending.reject(
            new Error(`${frame.error?.code ?? 'RPC_ERROR'}: ${frame.error?.message ?? 'failed'}`),
          )
        }
        break
      }
      case 'rpc:req': {
        if (!frame.targetNodeId) {
          await transport.send({
            type: 'rpc:res',
            id: frame.id,
            ok: false,
            error: {
              code: 'INVALID_TARGET',
              message: 'rpc:req requires explicit targetNodeId',
            },
          })
          return
        }
        const targetId = frame.targetNodeId
        const auth = await this.checkAuthorization(
          entry.principal,
          `rpc:${frame.method}`,
          targetId,
          frame.params,
        )
        if (!auth.ok) {
          await transport.send({
            type: 'rpc:res',
            id: frame.id,
            ok: false,
            error: { code: 'ACCESS_DENIED', message: auth.reason },
          })
          return
        }
        const target = this.nodes.get(targetId)
        if (!target) {
          await transport.send({
            type: 'rpc:res',
            id: frame.id,
            ok: false,
            error: { code: 'TARGET_NOT_FOUND', message: `Node "${targetId}" is not connected` },
          })
          return
        }
        const declared = target.manifest.provides.some(
          (c) => c.kind === 'command' && c.id === frame.method,
        )
        if (!declared) {
          await transport.send({
            type: 'rpc:res',
            id: frame.id,
            ok: false,
            error: {
              code: 'METHOD_NOT_FOUND',
              message: `Node "${targetId}" does not declare command "${frame.method}"`,
            },
          })
          return
        }
        try {
          const data = await this.dispatchInvoke(targetId, frame.method, frame.params)
          await transport.send({ type: 'rpc:res', id: frame.id, ok: true, data })
        } catch (err) {
          await transport.send({
            type: 'rpc:res',
            id: frame.id,
            ok: false,
            error: {
              code: 'EXECUTION_ERROR',
              message: err instanceof Error ? err.message : String(err),
            },
          })
        }
        break
      }
      case 'state:sub': {
        const auth = await this.checkAuthorization(
          entry.principal,
          `state:${frame.key}`,
          frame.nodeId,
        )
        if (!auth.ok) return
        const subKey = `${frame.nodeId}:${frame.key}`
        entry.subscriptions.add(subKey)
        const existing = this.states.get(subKey)
        if (existing) {
          await transport.send({
            type: 'state:snapshot',
            nodeId: existing.nodeId,
            key: existing.key,
            version: existing.version,
            data: existing.data,
          })
        }
        break
      }
      case 'state:unsub': {
        entry.subscriptions.delete(`${frame.nodeId}:${frame.key}`)
        break
      }
      case 'state:snapshot':
      case 'state:patch': {
        if (frame.nodeId !== entry.manifest.nodeId) return
        const declared = entry.manifest.provides.some(
          (c) => c.kind === 'state' && c.id === frame.key,
        )
        if (!declared) return
        const guardRes = await runMonotonicGuards(this.guards, {
          principal: entry.principal,
          action: `state:${frame.key}`,
          targetNodeId: entry.manifest.nodeId,
          params: frame.data,
        })
        if (guardRes.kind === 'deny') return

        const subKey = `${frame.nodeId}:${frame.key}`
        const record: StateRecord = {
          nodeId: frame.nodeId,
          key: frame.key,
          version: frame.version,
          data: frame.data,
          updatedAt: Date.now(),
        }
        this.states.set(subKey, record)
        for (const listener of this.stateListeners) {
          listener(record)
        }
        for (const subscriber of this.nodes.values()) {
          if (subscriber !== entry && subscriber.transport && subscriber.subscriptions.has(subKey)) {
            await subscriber.transport.send(frame).catch(() => {})
          }
        }
        break
      }
      case 'event:pub': {
        const env = frame.envelope
        if (env.sourceNodeId !== entry.manifest.nodeId) return
        const auth = await this.checkAuthorization(
          entry.principal,
          `event:${env.topic}`,
          undefined,
          env.payload,
        )
        if (!auth.ok) return

        const seen = this.channelIdempotency.get(env.channelId) ?? new Set<string>()
        if (seen.has(env.idempotencyKey)) {
          await transport.send({
            type: 'event:ack',
            channelId: env.channelId,
            seq: env.seq,
            duplicate: true,
          })
          return
        }
        seen.add(env.idempotencyKey)
        this.channelIdempotency.set(env.channelId, seen)

        const log = this.channelLogs.get(env.channelId) ?? []
        const assignedSeq = log.length + 1
        const stored: SyncEventEnvelope = { ...env, seq: assignedSeq }
        log.push(stored)
        this.channelLogs.set(env.channelId, log)

        await transport.send({
          type: 'event:ack',
          channelId: env.channelId,
          seq: assignedSeq,
          duplicate: false,
        })
        for (const listener of this.eventListeners) {
          listener(stored)
        }
        break
      }
      case 'event:resume': {
        const auth = await this.checkAuthorization(
          entry.principal,
          `event:${frame.channelId}`,
        )
        if (!auth.ok) return
        const events = this.getChannelEvents(frame.channelId, frame.afterSeq)
        for (const env of events) {
          await transport.send({ type: 'event:pub', envelope: env })
        }
        break
      }
      case 'stream:data': {
        const declared = entry.manifest.provides.some(
          (c) => c.kind === 'stream' && c.id === frame.streamId,
        )
        if (!declared) return
        const guardRes = await runMonotonicGuards(this.guards, {
          principal: entry.principal,
          action: `stream:${frame.streamId}`,
          targetNodeId: entry.manifest.nodeId,
        })
        if (guardRes.kind === 'deny') return
        for (const listener of this.streamListeners) {
          listener(frame, entry.manifest.nodeId)
        }
        break
      }
      default:
        break
    }
  }

  /**
   * Invokes a command on a connected or local node, enforcing access policy and monotonic guards.
   */
  async invoke(
    targetNodeId: string,
    method: string,
    params?: unknown,
    callerPrincipal: AccessPrincipal = OWNER_PRINCIPAL,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const auth = await this.checkAuthorization(
      callerPrincipal,
      `rpc:${method}`,
      targetNodeId,
      params,
    )
    if (!auth.ok) {
      throw new Error(`ACCESS_DENIED: ${auth.reason}`)
    }
    return this.dispatchInvoke(targetNodeId, method, params, timeoutMs)
  }

  private async dispatchInvoke(
    targetNodeId: string,
    method: string,
    params?: unknown,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const target = this.nodes.get(targetNodeId)
    if (!target) {
      throw new Error(`NODE_NOT_FOUND: ${targetNodeId}`)
    }
    const declared = target.manifest.provides.some(
      (c) => c.kind === 'command' && c.id === method,
    )
    if (!declared) {
      throw new Error(`METHOD_NOT_FOUND: ${targetNodeId}.${method}`)
    }

    if (target.localHandlers) {
      const handler = target.localHandlers.get(method)
      if (!handler) {
        throw new Error(`METHOD_NOT_FOUND: ${targetNodeId}.${method}`)
      }
      return await handler(params)
    }

    if (!target.transport) {
      throw new Error(`NODE_UNREACHABLE: ${targetNodeId}`)
    }

    const id = randomUUID()
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id)
        reject(new Error(`RPC_TIMEOUT: ${targetNodeId}.${method}`))
      }, timeoutMs)
      this.pendingRpcs.set(id, { targetNodeId, resolve, reject, timer })
    })

    await target.transport.send({
      type: 'rpc:req',
      id,
      targetNodeId,
      method,
      params,
    })

    return promise
  }

  private emitNodeChange(): void {
    for (const listener of this.nodeListeners) {
      try {
        listener()
      } catch {
        // Ignore listener errors
      }
    }
  }

  async dispose(): Promise<void> {
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer)
      pending.reject(new Error('DeviceCapabilityBus disposed'))
      this.pendingRpcs.delete(id)
    }

    const entries = Array.from(this.nodes.values())
    this.nodes.clear()
    for (const entry of entries) {
      entry.unsubFrame?.()
      entry.unsubClose?.()
      if (entry.transport) {
        await entry.transport.close().catch(() => {})
      }
    }
    this.emitNodeChange()
  }
}
