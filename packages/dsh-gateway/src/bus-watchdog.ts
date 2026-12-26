import { normalizeTenantId, type TransportChannel } from '@workbench/protocol'
import { makeScopedNodeKey } from './tenant-scope.js'

export const DEFAULT_NORMAL_PING_INTERVAL_MS = 10_000
export const DEFAULT_NORMAL_EVICT_TIMEOUT_MS = 25_000
export const DEFAULT_PHYSICAL_WATCHDOG_TIMEOUT_MS = 450
export const MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS = 500

export interface WatchdogTripEvent {
  tenantId: string
  nodeId: string
  idleMs: number
  timeoutMs: number
  reason: string
}

export interface LivenessEvictEvent {
  tenantId: string
  nodeId: string
  idleMs: number
  timeoutMs: number
  reason: string
}

export interface BusLivenessMonitorOptions {
  /** Automatically start the background timer when constructed on the bus (default false unless specified). */
  enabled?: boolean
  /** Normal node idle time before sending a ping probe (default 10_000 ms). */
  normalPingIntervalMs?: number
  /** Normal node silence duration before eviction (default 25_000 ms). */
  normalEvictTimeoutMs?: number
  /** Physical node watchdog timeout, clamped strictly to <= 500 ms (default 450 ms; probes at timeout/3 = 150 ms). */
  physicalWatchdogTimeoutMs?: number
  /** Injectable clock in ms for deterministic fake-timer testing (defaults to Date.now). */
  now?: () => number
  /** Optional external hook invoked whenever a physical watchdog trips. */
  onWatchdogTrip?: (event: WatchdogTripEvent) => void
  /** Optional external hook invoked whenever a normal node is evicted for silence. */
  onEvict?: (event: LivenessEvictEvent) => void
}

export interface TrackNodeLivenessInput {
  tenantId: string
  nodeId: string
  transport: TransportChannel
  isPhysical: boolean
  watchdogTimeoutMs?: number
}

interface TrackedNode {
  key: string
  tenantId: string
  nodeId: string
  transport: TransportChannel
  isPhysical: boolean
  probeIntervalMs: number
  timeoutMs: number
  lastActivityAt: number
  lastPingSentAt: number
}

export interface BusLivenessCallbacks {
  onWatchdogTrip: (event: WatchdogTripEvent) => void
  onEvict: (event: LivenessEvictEvent) => void
}

/**
 * Shared liveness & physical safety watchdog monitor for DeviceCapabilityBus:
 * - Normal nodes: 10s ping probe / 25s silent eviction
 * - Physical nodes: probes every `watchdogTimeoutMs / 3` (default 150ms),
 *   trips `onWatchdogTrip` at `<= 500 ms` silence to latch E-Stop and broadcast alerts.
 */
export class BusLivenessMonitor {
  private readonly normalPingIntervalMs: number
  private readonly normalEvictTimeoutMs: number
  private readonly physicalWatchdogTimeoutMs: number
  private readonly now: () => number
  private readonly callbacks: BusLivenessCallbacks
  private readonly tracked = new Map<string, TrackedNode>()

  private timer?: ReturnType<typeof setInterval>
  private timerCadenceMs = 0
  private running = false

  constructor(callbacks: BusLivenessCallbacks, options: BusLivenessMonitorOptions = {}) {
    this.normalPingIntervalMs = Math.max(100, options.normalPingIntervalMs ?? DEFAULT_NORMAL_PING_INTERVAL_MS)
    this.normalEvictTimeoutMs = Math.max(
      this.normalPingIntervalMs + 100,
      options.normalEvictTimeoutMs ?? DEFAULT_NORMAL_EVICT_TIMEOUT_MS,
    )
    this.physicalWatchdogTimeoutMs = Math.min(
      MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS,
      Math.max(30, options.physicalWatchdogTimeoutMs ?? DEFAULT_PHYSICAL_WATCHDOG_TIMEOUT_MS),
    )
    this.now = options.now ?? (() => Date.now())
    this.callbacks = {
      onWatchdogTrip: (ev) => {
        callbacks.onWatchdogTrip(ev)
        options.onWatchdogTrip?.(ev)
      },
      onEvict: (ev) => {
        callbacks.onEvict(ev)
        options.onEvict?.(ev)
      },
    }
  }

  get isRunning(): boolean {
    return this.running
  }

  get trackedCount(): number {
    return this.tracked.size
  }

  trackNode(input: TrackNodeLivenessInput): void {
    const tenantId = normalizeTenantId(input.tenantId)
    const key = makeScopedNodeKey(tenantId, input.nodeId)
    const nowMs = this.now()
    const timeoutMs = input.isPhysical
      ? Math.min(
          MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS,
          Math.max(30, input.watchdogTimeoutMs ?? this.physicalWatchdogTimeoutMs),
        )
      : this.normalEvictTimeoutMs
    const probeIntervalMs = input.isPhysical
      ? Math.max(15, Math.floor(timeoutMs / 3))
      : this.normalPingIntervalMs

    this.tracked.set(key, {
      key,
      tenantId,
      nodeId: input.nodeId,
      transport: input.transport,
      isPhysical: input.isPhysical,
      probeIntervalMs,
      timeoutMs,
      lastActivityAt: nowMs,
      lastPingSentAt: nowMs,
    })

    if (this.running) {
      this.syncTimerCadence()
    }
  }

  untrackNode(tenantId: string, nodeId: string): void {
    const key = makeScopedNodeKey(tenantId, nodeId)
    if (this.tracked.delete(key) && this.running) {
      this.syncTimerCadence()
    }
  }

  recordActivity(tenantId: string, nodeId: string): void {
    const entry = this.tracked.get(makeScopedNodeKey(tenantId, nodeId))
    if (entry) {
      entry.lastActivityAt = this.now()
    }
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.syncTimerCadence()
  }

  stop(): void {
    this.running = false
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
      this.timerCadenceMs = 0
    }
  }

  tick(): void {
    const nowMs = this.now()
    for (const entry of Array.from(this.tracked.values())) {
      const idleMs = nowMs - entry.lastActivityAt
      if (idleMs >= entry.timeoutMs) {
        this.tracked.delete(entry.key)
        if (entry.isPhysical) {
          this.callbacks.onWatchdogTrip({
            tenantId: entry.tenantId,
            nodeId: entry.nodeId,
            idleMs,
            timeoutMs: entry.timeoutMs,
            reason: `WATCHDOG_TIMEOUT: physical node "${entry.nodeId}" silent for ${Math.round(idleMs)}ms (limit ${entry.timeoutMs}ms)`,
          })
        } else {
          this.callbacks.onEvict({
            tenantId: entry.tenantId,
            nodeId: entry.nodeId,
            idleMs,
            timeoutMs: entry.timeoutMs,
            reason: `LIVENESS_TIMEOUT: node "${entry.nodeId}" silent for ${Math.round(idleMs)}ms`,
          })
        }
        continue
      }

      if (idleMs >= entry.probeIntervalMs && nowMs - entry.lastPingSentAt >= entry.probeIntervalMs) {
        entry.lastPingSentAt = nowMs
        void entry.transport.send({ type: 'ping', ts: nowMs }, { priority: 'control' }).catch(() => {
          // Transport close or subsequent tick handles eviction
        })
      }
    }

    if (this.running) {
      this.syncTimerCadence()
    }
  }

  dispose(): void {
    this.stop()
    this.tracked.clear()
  }

  private computeDesiredCadenceMs(): number {
    let minProbe = 0
    for (const entry of this.tracked.values()) {
      const candidate = entry.isPhysical
        ? Math.max(10, Math.floor(entry.probeIntervalMs / 2))
        : Math.max(50, Math.floor(entry.probeIntervalMs / 2))
      if (minProbe === 0 || candidate < minProbe) {
        minProbe = candidate
      }
    }
    return minProbe
  }

  private syncTimerCadence(): void {
    const desired = this.computeDesiredCadenceMs()
    if (desired === 0) {
      if (this.timer !== undefined) {
        clearInterval(this.timer)
        this.timer = undefined
        this.timerCadenceMs = 0
      }
      return
    }
    if (this.timer !== undefined && this.timerCadenceMs === desired) {
      return
    }
    if (this.timer !== undefined) {
      clearInterval(this.timer)
    }
    this.timerCadenceMs = desired
    this.timer = setInterval(() => this.tick(), desired)
    this.timer.unref?.()
  }
}
