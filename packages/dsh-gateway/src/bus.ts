import { randomUUID } from 'node:crypto'
import {
  DEFAULT_TENANT_ID, compileAccessPolicy, createTenantIsolationGuard, evaluateAccess,
  isAgentToolAllowed, normalizeTenantId, runMonotonicGuards, validateNodeManifest,
  type AccessAction, type AccessPolicy, type AccessPrincipal, type CapabilityDescriptor,
  type CompiledAccessPolicy, type GuardPhase, type MonotonicGuard, type NodeManifest,
  type PhysicalSafetyController, type StreamDataFrame, type SyncEventEnvelope,
  type TransportChannel, type WireFrame,
} from '@workbench/protocol'
import { attachTransportWithHandshake, type AttachTransportOptions, type AttachedNodeRecord } from './bus-handshake.js'
import {
  BusStateEventStore, cloneReadonlyCapability, cloneReadonlyManifest, indexManifestCapabilities,
  type BusStateEventStoreOptions, type ChannelFrameRouterDeps, type StateRecord, type TenantListenerFilter,
} from './bus-state-events.js'
import {
  BusStreamRouter,
  type BusStreamRouterOptions,
  type StreamRouterMetrics,
} from './bus-stream-router.js'
import {
  BusLivenessMonitor,
  type BusLivenessMonitorOptions,
  type LivenessEvictEvent,
  type WatchdogTripEvent,
} from './bus-watchdog.js'
import { makeScopedNodeKey } from './tenant-scope.js'

export type { AttachTransportOptions } from './bus-handshake.js'
export type { StateRecord, TenantListenerFilter } from './bus-state-events.js'
export type LocalCommandHandler = (params: unknown) => unknown | Promise<unknown>

export interface ConnectedNodeInfo {
  manifest: Readonly<NodeManifest>
  tenantId: string
  peerEndpointId?: string
  connectedAt: number
  transportKind: string
}

export interface InvokeOptions {
  signal?: AbortSignal
}

export interface AgentToolInvokeOptions extends InvokeOptions {
  timeoutMs?: number
  targetTenantId?: string
}

export interface AddGuardOptions {
  phase?: GuardPhase | 'both'
}

interface PendingBusRpc {
  targetTenantId: string
  targetNodeId: string
  resolve: (data: unknown) => void
  reject: (err: Error) => void
}

interface ConnectedNodeEntry extends AttachedNodeRecord {
  localHandlers?: Map<string, LocalCommandHandler>
}

export interface DeviceCapabilityBusOptions extends BusStateEventStoreOptions {
  policy?: AccessPolicy
  physicalSafety?: PhysicalSafetyController
  streamBackpressure?: BusStreamRouterOptions
  liveness?: BusLivenessMonitorOptions
}

const OWNER_PRINCIPAL: AccessPrincipal = Object.freeze({
  nodeId: 'host-owner',
  trustTier: 'owner-inproc',
})

/**
 * Central device capability bus enforcing compiled fail-closed access policies,
 * 2-phase monotonic security guards, bounded 4-channel routing, and abortable RPCs.
 */
export class DeviceCapabilityBus {
  private policy: AccessPolicy
  private compiledPolicy: CompiledAccessPolicy
  private _registryVersion = 0
  private readonly nodes = new Map<string, ConnectedNodeEntry>()
  private readonly tenantGuard: MonotonicGuard = createTenantIsolationGuard()
  private readonly preLookupGuards: MonotonicGuard[] = [this.tenantGuard]
  private readonly postLookupGuards: MonotonicGuard[] = [this.tenantGuard]
  private readonly store: BusStateEventStore
  private readonly streamRouter: BusStreamRouter
  private readonly liveness: BusLivenessMonitor
  private physicalSafety?: PhysicalSafetyController
  private unsubPhysicalSafety?: () => void
  private readonly pendingRpcs = new Map<string, PendingBusRpc>()
  private readonly nodeListeners = new Set<() => void>()
  private readonly routerDeps: ChannelFrameRouterDeps

  constructor(options: DeviceCapabilityBusOptions = {}) {
    this.policy = options.policy ?? { rules: [] }
    this.compiledPolicy = compileAccessPolicy(this.policy)
    this.store = new BusStateEventStore(options)
    this.streamRouter = new BusStreamRouter(options.streamBackpressure)
    this.liveness = new BusLivenessMonitor(
      { onWatchdogTrip: (ev) => this.handleWatchdogTrip(ev), onEvict: (ev) => this.handleLivenessEvict(ev) },
      options.liveness,
    )
    if (options.physicalSafety) this.setPhysicalSafety(options.physicalSafety)
    if (options.liveness && options.liveness.enabled !== false) this.liveness.start()
    this.routerDeps = {
      nodes: this.nodes,
      checkPreAuth: (p, a, t, params, tenant) => this.checkPreLookupAuth(p, a, t, params, tenant),
      checkPreGuardsOnly: async (p, a, t, tenant, params) =>
        (await runMonotonicGuards(this.preLookupGuards, { phase: 'pre-lookup', principal: p, action: a, targetNodeId: t, targetTenantId: tenant, params })).kind === 'allow',
      checkPostGuards: (p, a, t, tenant, cap, params) => this.checkPostLookupGuards(p, a, t, tenant, cap, params),
    }
  }

  get registryVersion(): number { return this._registryVersion }
  getPolicy(): AccessPolicy { return this.policy }
  getCompiledPolicy(): CompiledAccessPolicy { return this.compiledPolicy }

  setPolicy(policy: AccessPolicy): void {
    this.policy = policy
    this.compiledPolicy = compileAccessPolicy(policy)
    this._registryVersion += 1
  }

  addGuard(guard: MonotonicGuard, options?: AddGuardOptions): () => void {
    const phase = options?.phase ?? guard.phase ?? 'pre-lookup'
    const inPre = phase === 'pre-lookup' || phase === 'both'
    const inPost = phase === 'post-lookup' || phase === 'both'
    if (inPre) this.preLookupGuards.push(guard)
    if (inPost) this.postLookupGuards.push(guard)
    return () => {
      if (inPre) {
        const idx = this.preLookupGuards.indexOf(guard)
        if (idx !== -1) this.preLookupGuards.splice(idx, 1)
      }
      if (inPost) {
        const idx = this.postLookupGuards.indexOf(guard)
        if (idx !== -1) this.postLookupGuards.splice(idx, 1)
      }
    }
  }

  addPostLookupGuard(guard: MonotonicGuard): () => void { return this.addGuard(guard, { phase: 'post-lookup' }) }
  getPhysicalSafety(): PhysicalSafetyController | undefined { return this.physicalSafety }
  setPhysicalSafety(controller: PhysicalSafetyController | undefined): void {
    this.unsubPhysicalSafety?.()
    this.unsubPhysicalSafety = undefined
    this.physicalSafety = controller
    if (controller) {
      this.unsubPhysicalSafety = this.addPostLookupGuard(controller.guard)
    }
  }
  getStreamMetrics(): StreamRouterMetrics { return this.streamRouter.getMetrics() }
  getLivenessMonitor(): BusLivenessMonitor { return this.liveness }
  startLivenessMonitor(): void { this.liveness.start() }
  stopLivenessMonitor(): void { this.liveness.stop() }
  onState(listener: (record: StateRecord) => void, filter?: TenantListenerFilter): () => void { return this.store.onState(listener, filter) }
  onEvent(listener: (env: SyncEventEnvelope) => void, filter?: TenantListenerFilter): () => void { return this.store.onEvent(listener, filter) }
  onStream(listener: (frame: StreamDataFrame, sourceNodeId: string) => void, filter?: TenantListenerFilter): () => void { return this.streamRouter.onStream(listener, filter) }
  onNodeChange(listener: () => void): () => void {
    this.nodeListeners.add(listener)
    return () => this.nodeListeners.delete(listener)
  }

  listNodes(tenantId?: string): ConnectedNodeInfo[] {
    const filterTenant = tenantId !== undefined ? normalizeTenantId(tenantId) : undefined
    const out: ConnectedNodeInfo[] = []
    for (const entry of this.nodes.values()) {
      if (filterTenant !== undefined && entry.tenantId !== filterTenant) continue
      out.push({
        manifest: cloneReadonlyManifest(entry.manifest),
        tenantId: entry.tenantId,
        peerEndpointId: entry.principal.peerEndpointId,
        connectedAt: entry.connectedAt,
        transportKind: entry.transport?.kind ?? 'inproc',
      })
    }
    return out
  }

  getNodeManifest(nodeId: string, tenantId: string = DEFAULT_TENANT_ID): Readonly<NodeManifest> | undefined {
    const manifest = this.nodes.get(makeScopedNodeKey(tenantId, nodeId))?.manifest
    return manifest ? cloneReadonlyManifest(manifest) : undefined
  }

  findCapability(
    capId: string,
    tenantId?: string,
  ): Array<{ tenantId: string; nodeId: string; capability: Readonly<CapabilityDescriptor> }> {
    const filterTenant = tenantId !== undefined ? normalizeTenantId(tenantId) : undefined
    const out: Array<{ tenantId: string; nodeId: string; capability: Readonly<CapabilityDescriptor> }> = []
    for (const entry of this.nodes.values()) {
      if (filterTenant !== undefined && entry.tenantId !== filterTenant) continue
      const cap =
        entry.commandCaps.get(capId) ??
        entry.stateCaps.get(capId) ??
        entry.eventCaps.get(capId) ??
        entry.streamCaps.get(capId)
      if (cap) {
        out.push({ tenantId: entry.tenantId, nodeId: entry.manifest.nodeId, capability: cloneReadonlyCapability(cap) })
      }
    }
    return out
  }

  getState(nodeId: string, key: string, tenantId: string = DEFAULT_TENANT_ID): StateRecord | undefined {
    return this.store.getState(nodeId, key, tenantId)
  }

  getChannelEvents(
    channelId: string,
    afterSeq = 0,
    tenantId: string = DEFAULT_TENANT_ID,
    limit?: number,
  ): SyncEventEnvelope[] {
    return this.store.getChannelEvents(channelId, afterSeq, tenantId, limit)
  }

  registerLocalNode(
    manifest: NodeManifest,
    handlers: Record<string, LocalCommandHandler> = {},
    options?: { tenantId?: string },
  ): () => void {
    if (manifest.trustTier !== 'owner-inproc') {
      throw new Error('registerLocalNode requires trustTier === "owner-inproc"')
    }
    const validation = validateNodeManifest(manifest)
    if (!validation.ok) throw new Error(`Invalid local node manifest: ${validation.error}`)
    const tenantId = normalizeTenantId(options?.tenantId)
    const nodeKey = makeScopedNodeKey(tenantId, manifest.nodeId)
    if (this.nodes.has(nodeKey)) throw new Error(`Duplicate nodeId: ${manifest.nodeId} (tenant: ${tenantId})`)

    const storedManifest = structuredClone(manifest)
    const entry: ConnectedNodeEntry = {
      tenantId,
      manifest: storedManifest,
      principal: { nodeId: storedManifest.nodeId, trustTier: 'owner-inproc', tenantId: options?.tenantId },
      localHandlers: new Map(Object.entries(handlers)),
      ...indexManifestCapabilities(storedManifest),
      connectedAt: Date.now(),
      subscriptions: new Set(),
    }
    this.nodes.set(nodeKey, entry)
    this.bumpAndEmitNodeChange()
    return () => {
      if (this.nodes.get(nodeKey) === entry) {
        this.nodes.delete(nodeKey)
        this.bumpAndEmitNodeChange()
      }
    }
  }

  attachTransport(transport: TransportChannel, options: AttachTransportOptions): Promise<NodeManifest> {
    return attachTransportWithHandshake(transport, options, {
      hasNode: (nodeKey) => this.nodes.has(nodeKey),
      registerAttachedNode: (nodeKey, entry) => {
        this.nodes.set(nodeKey, entry)
        if (entry.transport) {
          const isPhysical = entry.manifest.provides.some((c) => c.sideEffects === 'physical')
          const metaTimeout =
            typeof entry.manifest.metadata?.watchdogTimeoutMs === 'number'
              ? entry.manifest.metadata.watchdogTimeoutMs
              : undefined
          this.liveness.trackNode({
            tenantId: entry.tenantId,
            nodeId: entry.manifest.nodeId,
            transport: entry.transport,
            isPhysical,
            watchdogTimeoutMs: metaTimeout,
          })
        }
        this.bumpAndEmitNodeChange()
      },
      removeAttachedNode: (nodeKey, entry, reason) => {
        if (this.nodes.get(nodeKey) === entry) {
          this.nodes.delete(nodeKey)
          this.liveness.untrackNode(entry.tenantId, entry.manifest.nodeId)
          this.streamRouter.removeNode(entry.tenantId, entry.manifest.nodeId)
          this.rejectNodePendingRpcs(entry.tenantId, entry.manifest.nodeId, reason)
          this.bumpAndEmitNodeChange()
        }
      },
      handleNodeFrame: (entry, frame) => this.handleNodeFrame(entry, frame),
    })
  }

  async disconnectNodesByPeer(peerEndpointId: string): Promise<number> {
    const norm = peerEndpointId.trim().toLowerCase()
    if (!norm) return 0
    const evicted: ConnectedNodeEntry[] = []
    for (const [key, entry] of this.nodes) {
      if (entry.principal.peerEndpointId?.toLowerCase() === norm) {
        this.nodes.delete(key)
        entry.unsubFrame?.()
        entry.unsubClose?.()
        this.liveness.untrackNode(entry.tenantId, entry.manifest.nodeId)
        this.streamRouter.removeNode(entry.tenantId, entry.manifest.nodeId)
        this.rejectNodePendingRpcs(entry.tenantId, entry.manifest.nodeId, 'PEER_REVOKED')
        evicted.push(entry)
      }
    }
    if (evicted.length > 0) {
      this.bumpAndEmitNodeChange()
      await Promise.all(evicted.map((e) => e.transport?.close().catch(() => {})))
    }
    return evicted.length
  }

  private async checkPreLookupAuth(
    principal: AccessPrincipal,
    action: AccessAction,
    targetNodeId?: string,
    params?: unknown,
    targetTenantId?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const staticDecision = evaluateAccess(this.compiledPolicy, principal, action, targetNodeId)
    if (staticDecision.kind === 'deny') return { ok: false, reason: staticDecision.reason }
    const guardDecision = await runMonotonicGuards(this.preLookupGuards, {
      phase: 'pre-lookup', principal, action, targetNodeId, targetTenantId, params,
    })
    return guardDecision.kind === 'deny' ? { ok: false, reason: guardDecision.reason } : { ok: true }
  }

  private async checkPostLookupGuards(
    principal: AccessPrincipal,
    action: AccessAction,
    targetNodeId: string,
    targetTenantId: string,
    capability: CapabilityDescriptor,
    params?: unknown,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const guardDecision = await runMonotonicGuards(this.postLookupGuards, {
      phase: 'post-lookup',
      principal,
      action,
      targetNodeId,
      targetTenantId,
      sideEffects: capability.sideEffects ?? 'unknown',
      capability: cloneReadonlyCapability(capability),
      params,
    })
    return guardDecision.kind === 'deny' ? { ok: false, reason: guardDecision.reason } : { ok: true }
  }

  private async handleNodeFrame(entry: ConnectedNodeEntry, frame: WireFrame): Promise<void> {
    const transport = entry.transport
    if (!transport) return
    this.liveness.recordActivity(entry.tenantId, entry.manifest.nodeId)
    const sendErr = (id: string, code: string, message: string) =>
      transport.send({ type: 'rpc:res', id, ok: false, error: { code, message } }, { priority: 'control' })

    if (frame.type === 'ping') {
      await transport.send({ type: 'pong', ts: frame.ts }, { priority: 'control' }).catch(() => {})
      return
    }
    if (frame.type === 'pong') {
      return
    }
    if (frame.type === 'stream:data') {
      await this.streamRouter.handleStreamData(entry, frame, this.routerDeps)
      return
    }
    if (frame.type === 'stream:ctrl') {
      await this.streamRouter.handleStreamControl(entry, frame, this.routerDeps)
      return
    }
    if (frame.type === 'rpc:res') {
      const pending = this.pendingRpcs.get(frame.id)
      if (!pending || pending.targetTenantId !== entry.tenantId || pending.targetNodeId !== entry.manifest.nodeId) return
      this.pendingRpcs.delete(frame.id)
      if (frame.ok) pending.resolve(frame.data)
      else pending.reject(new Error(`${frame.error?.code ?? 'RPC_ERROR'}: ${frame.error?.message ?? 'failed'}`))
      return
    }
    if (frame.type === 'rpc:req') {
      if (!frame.targetNodeId) return void (await sendErr(frame.id, 'INVALID_TARGET', 'rpc:req requires explicit targetNodeId'))
      const targetId = frame.targetNodeId
      const pre = await this.checkPreLookupAuth(entry.principal, `rpc:${frame.method}`, targetId, frame.params, entry.tenantId)
      if (!pre.ok) return void (await sendErr(frame.id, 'ACCESS_DENIED', pre.reason))
      const target = this.nodes.get(makeScopedNodeKey(entry.tenantId, targetId))
      if (!target) return void (await sendErr(frame.id, 'TARGET_NOT_FOUND', `Node "${targetId}" is not connected`))
      const cap = target.commandCaps.get(frame.method)
      if (!cap) return void (await sendErr(frame.id, 'METHOD_NOT_FOUND', `Node "${targetId}" does not declare command "${frame.method}"`))
      const post = await this.checkPostLookupGuards(entry.principal, `rpc:${frame.method}`, targetId, entry.tenantId, cap, frame.params)
      if (!post.ok) return void (await sendErr(frame.id, 'ACCESS_DENIED', post.reason))
      try {
        const data = await this.dispatchInvoke(target, frame.method, frame.params, 15_000)
        await transport.send({ type: 'rpc:res', id: frame.id, ok: true, data }, { priority: 'control' })
      } catch (err) {
        await sendErr(frame.id, 'EXECUTION_ERROR', err instanceof Error ? err.message : String(err))
      }
      return
    }
    await this.store.handleChannelFrame(entry, frame, this.routerDeps)
  }

  async invoke(
    targetNodeId: string,
    method: string,
    params?: unknown,
    callerPrincipal: AccessPrincipal = OWNER_PRINCIPAL,
    timeoutMs = 15_000,
    targetTenantId?: string,
    options?: InvokeOptions,
  ): Promise<unknown> {
    const resolvedTargetTenant = normalizeTenantId(targetTenantId ?? callerPrincipal.tenantId)
    const pre = await this.checkPreLookupAuth(callerPrincipal, `rpc:${method}`, targetNodeId, params, resolvedTargetTenant)
    if (!pre.ok) throw new Error(`ACCESS_DENIED: ${pre.reason}`)
    const target = this.nodes.get(makeScopedNodeKey(resolvedTargetTenant, targetNodeId))
    if (!target) throw new Error(`NODE_NOT_FOUND: ${targetNodeId}`)
    const cap = target.commandCaps.get(method)
    if (!cap) throw new Error(`METHOD_NOT_FOUND: ${targetNodeId}.${method}`)
    const post = await this.checkPostLookupGuards(callerPrincipal, `rpc:${method}`, targetNodeId, resolvedTargetTenant, cap, params)
    if (!post.ok) throw new Error(`ACCESS_DENIED: ${post.reason}`)
    return this.dispatchInvoke(target, method, params, timeoutMs, options)
  }

  async invokeAuthorizedAgentTool(
    targetNodeId: string,
    method: string,
    params: unknown,
    agentPrincipal: AccessPrincipal,
    options?: AgentToolInvokeOptions,
  ): Promise<unknown> {
    if (agentPrincipal.trustTier === 'owner-inproc') {
      throw new Error('AGENT_TOOL_FORBIDDEN: owner-inproc principal is not allowed for agent tools')
    }
    const resolvedTargetTenant = normalizeTenantId(options?.targetTenantId ?? agentPrincipal.tenantId)
    const target = this.nodes.get(makeScopedNodeKey(resolvedTargetTenant, targetNodeId))
    const cap = target?.commandCaps.get(method)
    if (!cap || !isAgentToolAllowed(this.compiledPolicy, targetNodeId, cap, resolvedTargetTenant)) {
      throw new Error(`AGENT_TOOL_FORBIDDEN: ${targetNodeId}.${method}`)
    }
    return this.invoke(targetNodeId, method, params, agentPrincipal, options?.timeoutMs, resolvedTargetTenant, {
      signal: options?.signal,
    })
  }

  private async dispatchInvoke(
    target: ConnectedNodeEntry,
    method: string,
    params?: unknown,
    timeoutMs = 15_000,
    options?: InvokeOptions,
  ): Promise<unknown> {
    const signal = options?.signal
    const targetNodeId = target.manifest.nodeId
    if (signal?.aborted) throw new Error(`RPC_ABORTED: ${targetNodeId}.${method}`)
    if (target.localHandlers) {
      const handler = target.localHandlers.get(method)
      if (!handler) throw new Error(`METHOD_NOT_FOUND: ${targetNodeId}.${method}`)
      return await handler(params)
    }
    if (!target.transport) throw new Error(`NODE_UNREACHABLE: ${targetNodeId}`)

    const id = randomUUID()
    let cancelPending!: () => void
    const promise = new Promise<unknown>((resolve, reject) => {
      let finished = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = signal
        ? () => {
            if (finished) return
            cancel()
            reject(new Error(`RPC_ABORTED: ${targetNodeId}.${method}`))
          }
        : undefined
      const cancel = () => {
        if (finished) return
        finished = true
        if (timer !== undefined) clearTimeout(timer)
        this.pendingRpcs.delete(id)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
      cancelPending = cancel
      timer = setTimeout(() => {
        if (finished) return
        cancel()
        reject(new Error(`RPC_TIMEOUT: ${targetNodeId}.${method}`))
      }, timeoutMs)
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true })
      this.pendingRpcs.set(id, {
        targetTenantId: target.tenantId,
        targetNodeId,
        resolve: (data) => {
          if (finished) return
          cancel()
          resolve(data)
        },
        reject: (err) => {
          if (finished) return
          cancel()
          reject(err)
        },
      })
    })

    try {
      await target.transport.send(
        { type: 'rpc:req', id, targetNodeId, method, params },
        { priority: 'control' },
      )
    } catch (err) {
      cancelPending()
      promise.catch(() => {})
      throw err
    }
    return promise
  }

  private rejectNodePendingRpcs(tenantId: string, nodeId: string, reason?: string): void {
    const err = new Error(`NODE_DISCONNECTED: ${nodeId}${reason ? ` (${reason})` : ''}`)
    for (const pending of Array.from(this.pendingRpcs.values())) {
      if (pending.targetTenantId === tenantId && pending.targetNodeId === nodeId) pending.reject(err)
    }
  }

  private bumpAndEmitNodeChange(): void {
    this._registryVersion += 1
    for (const listener of this.nodeListeners) {
      try {
        listener()
      } catch {
        // Ignore listener errors
      }
    }
  }

  private handleWatchdogTrip(event: WatchdogTripEvent): void {
    this.physicalSafety?.triggerEstop(event.reason, { tenantId: event.tenantId, nodeId: event.nodeId }, 'bus-watchdog')
    const published = this.store.publishEvent(event.tenantId, {
      channelId: 'safety.alerts',
      seq: 0,
      idempotencyKey: `watchdog-${event.tenantId}-${event.nodeId}-${randomUUID()}`,
      topic: 'safety.watchdog_trip',
      sourceNodeId: 'host-gateway',
      ts: Date.now(),
      payload: { code: 'WATCHDOG_TIMEOUT', ...event },
    })
    this.evictTrackedNode(event.tenantId, event.nodeId, 'WATCHDOG_TIMEOUT')
    if (published.stored) {
      for (const peer of this.nodes.values()) {
        if (peer.tenantId === event.tenantId && peer.transport) {
          void peer.transport.send({ type: 'event:pub', envelope: published.stored }, { priority: 'control' }).catch(() => {})
        }
      }
    }
  }

  private handleLivenessEvict(event: LivenessEvictEvent): void {
    this.evictTrackedNode(event.tenantId, event.nodeId, 'LIVENESS_TIMEOUT')
  }

  private evictTrackedNode(tenantId: string, nodeId: string, reason: string): void {
    const key = makeScopedNodeKey(tenantId, nodeId)
    const entry = this.nodes.get(key)
    if (!entry) return
    this.nodes.delete(key)
    entry.unsubFrame?.()
    entry.unsubClose?.()
    this.liveness.untrackNode(tenantId, nodeId)
    this.streamRouter.removeNode(tenantId, nodeId)
    this.rejectNodePendingRpcs(tenantId, nodeId, reason)
    this.bumpAndEmitNodeChange()
    void entry.transport?.close().catch(() => {})
  }

  async dispose(): Promise<void> {
    this.liveness.dispose()
    this.streamRouter.dispose()
    for (const pending of Array.from(this.pendingRpcs.values())) {
      pending.reject(new Error('DeviceCapabilityBus disposed'))
    }
    this.pendingRpcs.clear()
    const entries = Array.from(this.nodes.values())
    this.nodes.clear()
    for (const entry of entries) {
      entry.unsubFrame?.()
      entry.unsubClose?.()
      if (entry.transport) await entry.transport.close().catch(() => {})
    }
    this.bumpAndEmitNodeChange()
  }
}
