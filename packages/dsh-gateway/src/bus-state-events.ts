import {
  DEFAULT_TENANT_ID,
  normalizeTenantId,
  type AccessAction,
  type AccessPrincipal,
  type CapabilityDescriptor,
  type NodeManifest,
  type StreamDataFrame,
  type SyncEventEnvelope,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import { makeScopedChannelKey, makeScopedNodeKey, makeScopedStateKey } from './tenant-scope.js'

export const DEFAULT_MAX_EVENTS_PER_CHANNEL = 2048
export const DEFAULT_MAX_IDEMPOTENCY_KEYS = 4096
export const DEFAULT_MAX_EVENT_RESUME_BATCH = 200
export const DEFAULT_MAX_STATE_ENTRIES = 4096

export interface StateRecord {
  tenantId: string
  nodeId: string
  key: string
  version: number
  data: unknown
  updatedAt: number
}

export interface TenantListenerFilter {
  tenantId?: string
}

export interface BusStateEventStoreOptions {
  maxEventsPerChannel?: number
  maxIdempotencyKeys?: number
  maxEventResumeBatch?: number
  maxStateEntries?: number
}

export interface BusNodeRecord {
  tenantId: string
  manifest: NodeManifest
  principal: AccessPrincipal
  transport?: TransportChannel
  commandCaps: Map<string, CapabilityDescriptor>
  stateCaps: Map<string, CapabilityDescriptor>
  eventCaps: Map<string, CapabilityDescriptor>
  streamCaps: Map<string, CapabilityDescriptor>
  subscriptions: Set<string>
}

export interface ChannelFrameRouterDeps {
  nodes: ReadonlyMap<string, BusNodeRecord>
  checkPreAuth: (
    principal: AccessPrincipal,
    action: AccessAction,
    targetNodeId?: string,
    params?: unknown,
    targetTenantId?: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>
  checkPreGuardsOnly: (
    principal: AccessPrincipal,
    action: AccessAction,
    targetNodeId: string,
    targetTenantId: string,
    params?: unknown,
  ) => Promise<boolean>
  checkPostGuards: (
    principal: AccessPrincipal,
    action: AccessAction,
    targetNodeId: string,
    targetTenantId: string,
    capability: CapabilityDescriptor,
    params?: unknown,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>
}

interface ScopedListener<Fn> {
  fn: Fn
  tenantId?: string
}

export interface PublishEventResult {
  duplicate: boolean
  seq: number
  stored?: SyncEventEnvelope
}

export function cloneReadonlyCapability(cap: CapabilityDescriptor): Readonly<CapabilityDescriptor> {
  const cloned = structuredClone(cap)
  if (cloned.inputSchema) Object.freeze(cloned.inputSchema)
  if (cloned.outputSchema) Object.freeze(cloned.outputSchema)
  return Object.freeze(cloned)
}

export function cloneReadonlyManifest(manifest: NodeManifest): Readonly<NodeManifest> {
  const cloned = structuredClone(manifest)
  cloned.provides = cloned.provides.map((c) => cloneReadonlyCapability(c) as CapabilityDescriptor)
  Object.freeze(cloned.provides)
  if (cloned.requires) Object.freeze(cloned.requires)
  if (cloned.optionalRequires) Object.freeze(cloned.optionalRequires)
  if (cloned.metadata) Object.freeze(cloned.metadata)
  return Object.freeze(cloned)
}

export function indexManifestCapabilities(manifest: NodeManifest): {
  commandCaps: Map<string, CapabilityDescriptor>
  stateCaps: Map<string, CapabilityDescriptor>
  eventCaps: Map<string, CapabilityDescriptor>
  streamCaps: Map<string, CapabilityDescriptor>
} {
  const commandCaps = new Map<string, CapabilityDescriptor>()
  const stateCaps = new Map<string, CapabilityDescriptor>()
  const eventCaps = new Map<string, CapabilityDescriptor>()
  const streamCaps = new Map<string, CapabilityDescriptor>()
  for (const cap of manifest.provides) {
    if (cap.kind === 'command') commandCaps.set(cap.id, cap)
    else if (cap.kind === 'state') stateCaps.set(cap.id, cap)
    else if (cap.kind === 'event') eventCaps.set(cap.id, cap)
    else if (cap.kind === 'stream') streamCaps.set(cap.id, cap)
  }
  return { commandCaps, stateCaps, eventCaps, streamCaps }
}

/**
 * Bounded Channel 2 (shared state), Channel 3 (resumable ordered events), and
 * Channel 4 (ephemeral stream) router & tenant-scoped listener store.
 */
export class BusStateEventStore {
  private readonly maxEventsPerChannel: number
  private readonly maxIdempotencyKeys: number
  private readonly maxEventResumeBatch: number
  private readonly maxStateEntries: number

  private readonly states = new Map<string, StateRecord>()
  private readonly channelLogs = new Map<string, SyncEventEnvelope[]>()
  private readonly channelNextSeq = new Map<string, number>()
  private readonly channelIdempotency = new Map<string, Set<string>>()

  private readonly stateListeners = new Set<ScopedListener<(record: StateRecord) => void>>()
  private readonly eventListeners = new Set<ScopedListener<(env: SyncEventEnvelope) => void>>()
  private readonly streamListeners = new Set<
    ScopedListener<(frame: StreamDataFrame, sourceNodeId: string) => void>
  >()

  constructor(options: BusStateEventStoreOptions = {}) {
    this.maxEventsPerChannel = options.maxEventsPerChannel ?? DEFAULT_MAX_EVENTS_PER_CHANNEL
    this.maxIdempotencyKeys = options.maxIdempotencyKeys ?? DEFAULT_MAX_IDEMPOTENCY_KEYS
    this.maxEventResumeBatch = options.maxEventResumeBatch ?? DEFAULT_MAX_EVENT_RESUME_BATCH
    this.maxStateEntries = options.maxStateEntries ?? DEFAULT_MAX_STATE_ENTRIES
  }

  onState(listener: (record: StateRecord) => void, filter?: TenantListenerFilter): () => void {
    const entry: ScopedListener<(record: StateRecord) => void> = {
      fn: listener,
      tenantId: filter?.tenantId !== undefined ? normalizeTenantId(filter.tenantId) : undefined,
    }
    this.stateListeners.add(entry)
    return () => this.stateListeners.delete(entry)
  }

  onEvent(listener: (env: SyncEventEnvelope) => void, filter?: TenantListenerFilter): () => void {
    const entry: ScopedListener<(env: SyncEventEnvelope) => void> = {
      fn: listener,
      tenantId: filter?.tenantId !== undefined ? normalizeTenantId(filter.tenantId) : undefined,
    }
    this.eventListeners.add(entry)
    return () => this.eventListeners.delete(entry)
  }

  onStream(
    listener: (frame: StreamDataFrame, sourceNodeId: string) => void,
    filter?: TenantListenerFilter,
  ): () => void {
    const entry: ScopedListener<(frame: StreamDataFrame, sourceNodeId: string) => void> = {
      fn: listener,
      tenantId: filter?.tenantId !== undefined ? normalizeTenantId(filter.tenantId) : undefined,
    }
    this.streamListeners.add(entry)
    return () => this.streamListeners.delete(entry)
  }

  getState(nodeId: string, key: string, tenantId: string = DEFAULT_TENANT_ID): StateRecord | undefined {
    return this.states.get(makeScopedStateKey(tenantId, nodeId, key))
  }

  setState(record: StateRecord): void {
    const subKey = makeScopedStateKey(record.tenantId, record.nodeId, record.key)
    if (this.states.has(subKey)) {
      this.states.delete(subKey)
    } else if (this.states.size >= this.maxStateEntries) {
      const oldestKey = this.states.keys().next().value
      if (oldestKey !== undefined) this.states.delete(oldestKey)
    }
    this.states.set(subKey, record)

    for (const listener of this.stateListeners) {
      if (listener.tenantId !== undefined && listener.tenantId !== record.tenantId) continue
      try {
        listener.fn(record)
      } catch {
        // Isolate listener exceptions
      }
    }
  }

  publishEvent(tenantId: string, env: SyncEventEnvelope): PublishEventResult {
    const channelKey = makeScopedChannelKey(tenantId, env.channelId)
    let seen = this.channelIdempotency.get(channelKey)
    if (!seen) {
      seen = new Set<string>()
      this.channelIdempotency.set(channelKey, seen)
    }
    if (seen.has(env.idempotencyKey)) {
      return { duplicate: true, seq: env.seq }
    }
    if (seen.size >= this.maxIdempotencyKeys) {
      const oldestKey = seen.values().next().value
      if (oldestKey !== undefined) seen.delete(oldestKey)
    }
    seen.add(env.idempotencyKey)

    const assignedSeq = (this.channelNextSeq.get(channelKey) ?? 0) + 1
    this.channelNextSeq.set(channelKey, assignedSeq)

    const stored: SyncEventEnvelope = { ...env, seq: assignedSeq }
    let log = this.channelLogs.get(channelKey)
    if (!log) {
      log = []
      this.channelLogs.set(channelKey, log)
    }
    log.push(stored)
    if (log.length > this.maxEventsPerChannel) log.shift()

    for (const listener of this.eventListeners) {
      if (listener.tenantId !== undefined && listener.tenantId !== tenantId) continue
      try {
        listener.fn(stored)
      } catch {
        // Isolate listener exceptions
      }
    }

    return { duplicate: false, seq: assignedSeq, stored }
  }

  getChannelEvents(
    channelId: string,
    afterSeq = 0,
    tenantId: string = DEFAULT_TENANT_ID,
    limit?: number,
  ): SyncEventEnvelope[] {
    const log = this.channelLogs.get(makeScopedChannelKey(tenantId, channelId))
    if (!log || log.length === 0) return []
    const baseSeq = log[0]!.seq
    const startIdx = afterSeq < baseSeq ? 0 : Math.floor(afterSeq - baseSeq + 1)
    if (startIdx >= log.length) return []
    if (limit !== undefined) {
      const capped = Math.max(0, Math.min(limit, this.maxEventsPerChannel))
      return log.slice(startIdx, startIdx + capped)
    }
    return log.slice(startIdx)
  }

  getResumeBatch(
    channelId: string,
    afterSeq: number,
    tenantId: string = DEFAULT_TENANT_ID,
  ): SyncEventEnvelope[] {
    return this.getChannelEvents(channelId, afterSeq, tenantId, this.maxEventResumeBatch)
  }

  emitStream(tenantId: string, frame: StreamDataFrame, sourceNodeId: string): void {
    for (const listener of this.streamListeners) {
      if (listener.tenantId !== undefined && listener.tenantId !== tenantId) continue
      try {
        listener.fn(frame, sourceNodeId)
      } catch {
        // Isolate listener exceptions
      }
    }
  }

  async handleChannelFrame(
    entry: BusNodeRecord,
    frame: WireFrame,
    deps: ChannelFrameRouterDeps,
  ): Promise<boolean> {
    const transport = entry.transport
    if (!transport) return false

    switch (frame.type) {
      case 'state:sub': {
        const auth = await deps.checkPreAuth(
          entry.principal,
          `state:${frame.key}`,
          frame.nodeId,
          undefined,
          entry.tenantId,
        )
        if (!auth.ok) return true
        const subKey = makeScopedStateKey(entry.tenantId, frame.nodeId, frame.key)
        entry.subscriptions.add(subKey)
        const existing = this.getState(frame.nodeId, frame.key, entry.tenantId)
        if (existing) {
          await transport.send(
            {
              type: 'state:snapshot',
              nodeId: existing.nodeId,
              key: existing.key,
              version: existing.version,
              data: existing.data,
            },
            { priority: 'control' },
          )
        }
        return true
      }
      case 'state:unsub': {
        entry.subscriptions.delete(makeScopedStateKey(entry.tenantId, frame.nodeId, frame.key))
        return true
      }
      case 'state:snapshot':
      case 'state:patch': {
        if (frame.nodeId !== entry.manifest.nodeId) return true
        const cap = entry.stateCaps.get(frame.key)
        if (!cap) return true
        const preOk = await deps.checkPreGuardsOnly(
          entry.principal,
          `state:${frame.key}`,
          entry.manifest.nodeId,
          entry.tenantId,
          frame.data,
        )
        if (!preOk) return true
        const post = await deps.checkPostGuards(
          entry.principal,
          `state:${frame.key}`,
          entry.manifest.nodeId,
          entry.tenantId,
          cap,
          frame.data,
        )
        if (!post.ok) return true

        const subKey = makeScopedStateKey(entry.tenantId, frame.nodeId, frame.key)
        this.setState({
          tenantId: entry.tenantId,
          nodeId: frame.nodeId,
          key: frame.key,
          version: frame.version,
          data: frame.data,
          updatedAt: Date.now(),
        })
        for (const subscriber of deps.nodes.values()) {
          if (
            subscriber !== entry &&
            subscriber.tenantId === entry.tenantId &&
            subscriber.transport &&
            subscriber.subscriptions.has(subKey)
          ) {
            await subscriber.transport.send(frame, { priority: 'control' }).catch(() => {})
          }
        }
        return true
      }
      case 'event:pub': {
        const env = frame.envelope
        if (env.sourceNodeId !== entry.manifest.nodeId) return true
        const cap = entry.eventCaps.get(env.topic) ?? entry.eventCaps.get(env.channelId)
        if (!cap) return true
        const preAuth = await deps.checkPreAuth(
          entry.principal,
          `event:${env.topic}`,
          entry.manifest.nodeId,
          env.payload,
          entry.tenantId,
        )
        if (!preAuth.ok) return true
        const postAuth = await deps.checkPostGuards(
          entry.principal,
          `event:${env.topic}`,
          entry.manifest.nodeId,
          entry.tenantId,
          cap,
          env.payload,
        )
        if (!postAuth.ok) return true

        const published = this.publishEvent(entry.tenantId, env)
        await transport.send(
          {
            type: 'event:ack',
            channelId: env.channelId,
            seq: published.seq,
            duplicate: published.duplicate,
          },
          { priority: 'control' },
        )
        return true
      }
      case 'event:resume': {
        const auth = await deps.checkPreAuth(
          entry.principal,
          `event:${frame.channelId}`,
          undefined,
          undefined,
          entry.tenantId,
        )
        if (!auth.ok) return true
        const events = this.getResumeBatch(frame.channelId, frame.afterSeq, entry.tenantId)
        for (const env of events) {
          await transport.send({ type: 'event:pub', envelope: env }, { priority: 'control' })
        }
        return true
      }
      case 'stream:data': {
        const cap = entry.streamCaps.get(frame.streamId)
        if (!cap) return true
        const preOk = await deps.checkPreGuardsOnly(
          entry.principal,
          `stream:${frame.streamId}`,
          entry.manifest.nodeId,
          entry.tenantId,
        )
        if (!preOk) return true
        const post = await deps.checkPostGuards(
          entry.principal,
          `stream:${frame.streamId}`,
          entry.manifest.nodeId,
          entry.tenantId,
          cap,
        )
        if (!post.ok) return true
        this.emitStream(entry.tenantId, frame, entry.manifest.nodeId)
        return true
      }
      case 'stream:ctrl': {
        if (!frame.targetNodeId) return true
        const preAuth = await deps.checkPreAuth(
          entry.principal,
          `stream:${frame.streamId}`,
          frame.targetNodeId,
          undefined,
          entry.tenantId,
        )
        if (!preAuth.ok) return true
        const target = deps.nodes.get(makeScopedNodeKey(entry.tenantId, frame.targetNodeId))
        if (!target?.transport) return true
        const cap = target.streamCaps.get(frame.streamId)
        if (!cap) return true
        const post = await deps.checkPostGuards(
          entry.principal,
          `stream:${frame.streamId}`,
          frame.targetNodeId,
          entry.tenantId,
          cap,
        )
        if (!post.ok) return true
        await target.transport.send(frame, { priority: 'control' }).catch(() => {})
        return true
      }
      default:
        return false
    }
  }
}
