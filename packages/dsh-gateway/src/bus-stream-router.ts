import {
  normalizeTenantId,
  type StreamControlFrame,
  type StreamDataFrame,
  type TransportChannel,
} from '@workbench/protocol'
import type {
  BusNodeRecord,
  ChannelFrameRouterDeps,
  TenantListenerFilter,
} from './bus-state-events.js'
import { makeScopedNodeKey } from './tenant-scope.js'

export interface StreamBackpressurePolicy {
  /** Bounded drop-oldest ring buffer depth per subscriber (default 8). */
  maxBufferedFrames: number
  /** Always drop oldest telemetry frames; never block Priority-0 RPC/control plane. */
  dropStrategy: 'drop-oldest'
  /** Optional gateway-side downsampling ceiling (e.g. 50Hz -> 20Hz). */
  maxFramesPerSec?: number
  /** High-water socket write buffer threshold in bytes (default 64 KiB). */
  wsHighWaterBytes: number
}

export const DEFAULT_STREAM_BACKPRESSURE_POLICY: Readonly<StreamBackpressurePolicy> = Object.freeze({
  maxBufferedFrames: 8,
  dropStrategy: 'drop-oldest',
  wsHighWaterBytes: 65_536,
})

export const DEFAULT_MAX_TRACKED_STREAMS = 4096

export interface BusStreamRouterOptions extends Partial<StreamBackpressurePolicy> {
  /** Injectable clock in ms for deterministic downsampling tests (defaults to Date.now). */
  now?: () => number
  /** Retry delay (ms) when a subscriber socket exceeds wsHighWaterBytes (default 10ms). */
  highWaterRetryMs?: number
  /** Upper bound on tracked `(tenant, node, channel, stream)` seq entries (default 4096). */
  maxTrackedStreams?: number
}

export interface StreamRouterMetrics {
  forwardedFrames: number
  droppedFrames: number
  staleDroppedFrames: number
  downsampledFrames: number
  highWaterDrops: number
  activeSubscriptions: number
}

interface ScopedStreamListener {
  fn: (frame: StreamDataFrame, sourceNodeId: string) => void
  tenantId?: string
}

interface SubscriberSession {
  key: string
  tenantId: string
  sourceNodeId: string
  streamId: string
  subscriberNodeId: string
  transport: TransportChannel
  paused: boolean
  minIntervalMs: number
  lastAcceptedMs: number
  queue: StreamDataFrame[]
  draining: boolean
  retryTimer?: ReturnType<typeof setTimeout>
  closed: boolean
}

const KEY_SEP = '\u0000'

function makeStreamSourceKey(tenantId: string, sourceNodeId: string, streamId: string): string {
  return `${tenantId}${KEY_SEP}${sourceNodeId}${KEY_SEP}${streamId}`
}

function makeSeqKey(
  tenantId: string,
  sourceNodeId: string,
  channelId: string,
  streamId: string,
): string {
  return `${tenantId}${KEY_SEP}${sourceNodeId}${KEY_SEP}${channelId}${KEY_SEP}${streamId}`
}

function readTransportBufferedBytes(transport: TransportChannel): number {
  const candidate = transport as TransportChannel & {
    bufferedAmount?: unknown
    getBufferedBytes?: () => number
  }
  if (typeof candidate.getBufferedBytes === 'function') {
    const n = candidate.getBufferedBytes()
    return typeof n === 'number' && Number.isFinite(n) ? n : 0
  }
  if (typeof candidate.bufferedAmount === 'number' && Number.isFinite(candidate.bufferedAmount)) {
    return candidate.bufferedAmount
  }
  return 0
}

/**
 * Channel 4 ephemeral stream router enforcing:
 * - Authorized tenant-scoped `stream:ctrl` (open/close/pause/resume) with mandatory `targetNodeId`
 * - Monotonic `seq` stale-frame rejection (`frame.seq <= lastSeq`)
 * - Optional `maxFramesPerSec` downsampling
 * - Bounded drop-oldest ring buffer (`maxBufferedFrames = 8`) & `wsHighWaterBytes` (64 KiB) guard
 * - Strict Priority-0 (`control`) vs Priority-1 (`telemetry`) transport routing
 */
export class BusStreamRouter {
  private readonly policy: StreamBackpressurePolicy
  private readonly now: () => number
  private readonly highWaterRetryMs: number
  private readonly maxTrackedStreams: number

  private readonly streamListeners = new Set<ScopedStreamListener>()
  private readonly lastSeqByStream = new Map<string, number>()
  private readonly subsBySource = new Map<string, Map<string, SubscriberSession>>()

  private forwardedFrames = 0
  private droppedFrames = 0
  private staleDroppedFrames = 0
  private downsampledFrames = 0
  private highWaterDrops = 0

  constructor(options: BusStreamRouterOptions = {}) {
    this.policy = {
      maxBufferedFrames: Math.max(1, options.maxBufferedFrames ?? DEFAULT_STREAM_BACKPRESSURE_POLICY.maxBufferedFrames),
      dropStrategy: 'drop-oldest',
      maxFramesPerSec: options.maxFramesPerSec,
      wsHighWaterBytes: Math.max(1024, options.wsHighWaterBytes ?? DEFAULT_STREAM_BACKPRESSURE_POLICY.wsHighWaterBytes),
    }
    this.now = options.now ?? (() => Date.now())
    this.highWaterRetryMs = Math.max(1, options.highWaterRetryMs ?? 10)
    this.maxTrackedStreams = Math.max(1, options.maxTrackedStreams ?? DEFAULT_MAX_TRACKED_STREAMS)
  }

  onStream(
    listener: (frame: StreamDataFrame, sourceNodeId: string) => void,
    filter?: TenantListenerFilter,
  ): () => void {
    const entry: ScopedStreamListener = {
      fn: listener,
      tenantId: filter?.tenantId !== undefined ? normalizeTenantId(filter.tenantId) : undefined,
    }
    this.streamListeners.add(entry)
    return () => this.streamListeners.delete(entry)
  }

  getMetrics(): StreamRouterMetrics {
    let activeSubscriptions = 0
    for (const subs of this.subsBySource.values()) {
      activeSubscriptions += subs.size
    }
    return {
      forwardedFrames: this.forwardedFrames,
      droppedFrames: this.droppedFrames,
      staleDroppedFrames: this.staleDroppedFrames,
      downsampledFrames: this.downsampledFrames,
      highWaterDrops: this.highWaterDrops,
      activeSubscriptions,
    }
  }

  async handleStreamControl(
    entry: BusNodeRecord,
    frame: StreamControlFrame,
    deps: ChannelFrameRouterDeps,
  ): Promise<boolean> {
    if (!frame.targetNodeId) {
      return false
    }
    const preAuth = await deps.checkPreAuth(
      entry.principal,
      `stream:${frame.streamId}`,
      frame.targetNodeId,
      undefined,
      entry.tenantId,
    )
    if (!preAuth.ok) return false

    const target = deps.nodes.get(makeScopedNodeKey(entry.tenantId, frame.targetNodeId))
    if (!target) return false
    const cap = target.streamCaps.get(frame.streamId)
    if (!cap) return false

    const postAuth = await deps.checkPostGuards(
      entry.principal,
      `stream:${frame.streamId}`,
      frame.targetNodeId,
      entry.tenantId,
      cap,
    )
    if (!postAuth.ok) return false

    const sourceKey = makeStreamSourceKey(entry.tenantId, frame.targetNodeId, frame.streamId)
    const subscriberId = entry.manifest.nodeId

    if (frame.action === 'open' && entry.transport) {
      let subs = this.subsBySource.get(sourceKey)
      if (!subs) {
        subs = new Map()
        this.subsBySource.set(sourceKey, subs)
      }
      const effectiveHz = this.resolveEffectiveMaxHz(frame.maxHz)
      const minIntervalMs = effectiveHz !== undefined ? 1000 / effectiveHz : 0
      const existing = subs.get(subscriberId)
      if (existing) {
        existing.paused = false
        existing.minIntervalMs = minIntervalMs
        existing.transport = entry.transport
      } else {
        subs.set(subscriberId, {
          key: `${sourceKey}${KEY_SEP}${subscriberId}`,
          tenantId: entry.tenantId,
          sourceNodeId: frame.targetNodeId,
          streamId: frame.streamId,
          subscriberNodeId: subscriberId,
          transport: entry.transport,
          paused: false,
          minIntervalMs,
          lastAcceptedMs: -Infinity,
          queue: [],
          draining: false,
          closed: false,
        })
      }
    } else if (frame.action === 'pause') {
      const sub = this.subsBySource.get(sourceKey)?.get(subscriberId)
      if (sub) {
        sub.paused = true
        sub.queue.length = 0
        this.clearRetryTimer(sub)
      }
    } else if (frame.action === 'resume') {
      const sub = this.subsBySource.get(sourceKey)?.get(subscriberId)
      if (sub) {
        sub.paused = false
      }
    } else if (frame.action === 'close') {
      const subs = this.subsBySource.get(sourceKey)
      const sub = subs?.get(subscriberId)
      if (sub) {
        this.closeSession(sub)
        subs?.delete(subscriberId)
        if (subs && subs.size === 0) this.subsBySource.delete(sourceKey)
      }
    }

    if (target.transport) {
      await target.transport.send(frame, { priority: 'control' }).catch(() => {})
    }
    return true
  }

  async handleStreamData(
    entry: BusNodeRecord,
    frame: StreamDataFrame,
    deps: ChannelFrameRouterDeps,
  ): Promise<boolean> {
    const cap = entry.streamCaps.get(frame.streamId)
    if (!cap) return false

    const preOk = await deps.checkPreGuardsOnly(
      entry.principal,
      `stream:${frame.streamId}`,
      entry.manifest.nodeId,
      entry.tenantId,
    )
    if (!preOk) return false

    const post = await deps.checkPostGuards(
      entry.principal,
      `stream:${frame.streamId}`,
      entry.manifest.nodeId,
      entry.tenantId,
      cap,
    )
    if (!post.ok) return false

    const seqKey = makeSeqKey(entry.tenantId, entry.manifest.nodeId, frame.channelId, frame.streamId)
    const lastSeq = this.lastSeqByStream.get(seqKey)
    if (lastSeq !== undefined && frame.seq <= lastSeq) {
      this.staleDroppedFrames += 1
      return false
    }
    if (lastSeq !== undefined) {
      this.lastSeqByStream.delete(seqKey)
    } else if (this.lastSeqByStream.size >= this.maxTrackedStreams) {
      const oldestKey = this.lastSeqByStream.keys().next().value
      if (oldestKey !== undefined) this.lastSeqByStream.delete(oldestKey)
    }
    this.lastSeqByStream.set(seqKey, frame.seq)

    for (const listener of this.streamListeners) {
      if (listener.tenantId !== undefined && listener.tenantId !== entry.tenantId) continue
      try {
        listener.fn(frame, entry.manifest.nodeId)
      } catch {
        // Isolate listener exceptions
      }
    }

    const sourceKey = makeStreamSourceKey(entry.tenantId, entry.manifest.nodeId, frame.streamId)
    const subs = this.subsBySource.get(sourceKey)
    if (!subs || subs.size === 0) return true

    const nowMs = this.now()
    for (const sub of subs.values()) {
      if (sub.closed || sub.paused) continue
      if (sub.minIntervalMs > 0 && nowMs - sub.lastAcceptedMs < sub.minIntervalMs) {
        this.downsampledFrames += 1
        continue
      }
      sub.lastAcceptedMs = nowMs

      if (sub.queue.length >= this.policy.maxBufferedFrames) {
        sub.queue.shift()
        this.droppedFrames += 1
      }
      sub.queue.push(frame)
      this.drainSubscriber(sub)
    }

    return true
  }

  removeNode(tenantId: string, nodeId: string): void {
    const normTenant = normalizeTenantId(tenantId)
    const seqPrefix = `${normTenant}${KEY_SEP}${nodeId}${KEY_SEP}`
    for (const key of Array.from(this.lastSeqByStream.keys())) {
      if (key.startsWith(seqPrefix)) this.lastSeqByStream.delete(key)
    }

    const sourcePrefix = `${normTenant}${KEY_SEP}${nodeId}${KEY_SEP}`
    for (const [sourceKey, subs] of Array.from(this.subsBySource.entries())) {
      if (sourceKey.startsWith(sourcePrefix)) {
        for (const sub of subs.values()) this.closeSession(sub)
        this.subsBySource.delete(sourceKey)
        continue
      }
      const asSub = subs.get(nodeId)
      if (asSub && asSub.tenantId === normTenant) {
        this.closeSession(asSub)
        subs.delete(nodeId)
        if (subs.size === 0) this.subsBySource.delete(sourceKey)
      }
    }
  }

  dispose(): void {
    for (const subs of this.subsBySource.values()) {
      for (const sub of subs.values()) this.closeSession(sub)
    }
    this.subsBySource.clear()
    this.lastSeqByStream.clear()
    this.streamListeners.clear()
  }

  private resolveEffectiveMaxHz(requestedHz?: number): number | undefined {
    const capHz = this.policy.maxFramesPerSec
    if (requestedHz !== undefined && capHz !== undefined) {
      return Math.min(requestedHz, capHz)
    }
    return requestedHz ?? capHz
  }

  private clearRetryTimer(sub: SubscriberSession): void {
    if (sub.retryTimer !== undefined) {
      clearTimeout(sub.retryTimer)
      sub.retryTimer = undefined
    }
  }

  private closeSession(sub: SubscriberSession): void {
    sub.closed = true
    sub.queue.length = 0
    this.clearRetryTimer(sub)
  }

  private drainSubscriber(sub: SubscriberSession): void {
    if (sub.draining || sub.closed || sub.paused || sub.queue.length === 0) return

    const bufferedBytes = readTransportBufferedBytes(sub.transport)
    if (bufferedBytes > this.policy.wsHighWaterBytes) {
      this.highWaterDrops += 1
      if (sub.retryTimer === undefined) {
        sub.retryTimer = setTimeout(() => {
          sub.retryTimer = undefined
          this.drainSubscriber(sub)
        }, this.highWaterRetryMs)
        sub.retryTimer.unref?.()
      }
      return
    }

    const nextFrame = sub.queue.shift()
    if (!nextFrame) return

    sub.draining = true
    void sub.transport
      .send(nextFrame, { priority: 'telemetry' })
      .then(() => {
        this.forwardedFrames += 1
      })
      .catch(() => {
        // Transport send failures are isolated; transport close handles cleanup.
      })
      .finally(() => {
        sub.draining = false
        if (!sub.closed && !sub.paused && sub.queue.length > 0) {
          this.drainSubscriber(sub)
        }
      })
  }
}
