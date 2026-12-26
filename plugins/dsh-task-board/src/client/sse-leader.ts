import type { BoardEventRecord, BoardEventType, ConnectionState } from './types-client.js'

export type SseLeaderMode = 'web_locks' | 'broadcast_lease' | 'direct_fallback'

export interface SseLeaderEnvironment {
  hasWebLocks?: boolean
  requestLock?: (
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>,
  ) => Promise<void>
  createBroadcastChannel?: (name: string) => BroadcastChannelLike | null
  createEventSource?: (url: string) => EventSourceLike
  isOnline?: () => boolean
  isDocumentHidden?: () => boolean
  addWindowListener?: (type: string, handler: EventListener) => void
  removeWindowListener?: (type: string, handler: EventListener) => void
  addDocumentListener?: (type: string, handler: EventListener) => void
  removeDocumentListener?: (type: string, handler: EventListener) => void
  now?: () => number
  random?: () => number
  tabId?: string
}

export interface BroadcastChannelLike {
  onmessage: ((ev: { data: unknown }) => void) | null
  postMessage: (msg: unknown) => void
  close: () => void
}

export interface EventSourceLike {
  onopen: (() => void) | null
  onmessage: ((ev: { data: string }) => void) | null
  onerror: (() => void) | null
  addEventListener: (type: string, listener: (ev: { data: string }) => void) => void
  close: () => void
}

export interface SseLeaderOptions {
  apiPrefix: string
  eventTypes: readonly BoardEventType[]
  getCursor: () => number
  onEvent: (event: BoardEventRecord) => void
  onResyncRequired: () => void
  onStateChange: (state: ConnectionState) => void
  onLeaderConnected?: () => void
  heartbeatIntervalMs?: number
  leaseTimeoutMs?: number
  env?: SseLeaderEnvironment
}

export interface SseLeaderController {
  readonly mode: SseLeaderMode
  readonly tabId: string
  isLeader: () => boolean
  start: () => void
  stop: () => void
  reconnect: () => void
}

type ChannelWireMessage =
  | { type: 'leader-query'; tabId: string }
  | { type: 'leader-hb'; tabId: string; ts: number }
  | { type: 'leader-resign'; tabId: string }
  | { type: 'sse-event'; fromTabId: string; event: BoardEventRecord }
  | { type: 'sse-resync'; fromTabId: string }
  | { type: 'sse-state'; fromTabId: string; state: ConnectionState }

function resolveDefaultEnv(): Required<SseLeaderEnvironment> {
  const nav = typeof navigator !== 'undefined' ? (navigator as unknown as {
    onLine?: boolean
    locks?: {
      request?: (
        name: string,
        opts: { signal?: AbortSignal },
        cb: () => Promise<void>,
      ) => Promise<void>
    }
  }) : undefined
  const hasWebLocks = typeof nav?.locks?.request === 'function'

  return {
    hasWebLocks,
    requestLock: (name, options, callback) => {
      if (!nav?.locks?.request) return Promise.resolve()
      return nav.locks.request(name, options, callback)
    },
    createBroadcastChannel: (name) => {
      if (typeof BroadcastChannel === 'undefined') return null
      try {
        return new BroadcastChannel(name) as unknown as BroadcastChannelLike
      } catch {
        return null
      }
    },
    createEventSource: (url) => new EventSource(url) as unknown as EventSourceLike,
    isOnline: () => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true),
    isDocumentHidden: () => (typeof document !== 'undefined' ? Boolean(document.hidden) : false),
    addWindowListener: (type, handler) => {
      if (typeof window !== 'undefined') window.addEventListener(type, handler)
    },
    removeWindowListener: (type, handler) => {
      if (typeof window !== 'undefined') window.removeEventListener(type, handler)
    },
    addDocumentListener: (type, handler) => {
      if (typeof document !== 'undefined') document.addEventListener(type, handler)
    },
    removeDocumentListener: (type, handler) => {
      if (typeof document !== 'undefined') document.removeEventListener(type, handler)
    },
    now: () => Date.now(),
    random: () => Math.random(),
    tabId: `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  }
}

/**
 * Dual-Mode Zero-Crash Single-Leader SSE controller:
 * - Mode 1 (`web_locks`): Secure Context (`navigator.locks` + `BroadcastChannel`) with
 *   deterministic `pagehide`/`freeze` release preventing zombie locks.
 * - Mode 2 (`broadcast_lease`): LAN HTTP fallback (`navigator.locks === undefined`) using
 *   `BroadcastChannel` 3s leader heartbeats, 7s+jitter follower lease takeover, and `<50ms`
 *   resignation handoff on `pagehide`/`beforeunload`.
 * - Mode 3 (`direct_fallback`): No `BroadcastChannel` -> direct `EventSource` pausing on `document.hidden`.
 */
export function createSseLeaderController(options: SseLeaderOptions): SseLeaderController {
  const defaults = resolveDefaultEnv()
  const env: Required<SseLeaderEnvironment> = {
    ...defaults,
    ...(options.env ?? {}),
  }
  const heartbeatIntervalMs = Math.max(200, options.heartbeatIntervalMs ?? 3_000)
  const leaseTimeoutMs = Math.max(heartbeatIntervalMs * 2, options.leaseTimeoutMs ?? 7_000)
  const channelName = `dsh-task-board-sse-v1:${options.apiPrefix}`
  const lockName = `dsh-task-board-sse-leader:${options.apiPrefix}`
  const tabId = env.tabId

  let channel: BroadcastChannelLike | null = env.createBroadcastChannel(channelName)
  const mode: SseLeaderMode = channel
    ? env.hasWebLocks
      ? 'web_locks'
      : 'broadcast_lease'
    : 'direct_fallback'

  let started = false
  let stopped = false
  let leader = false
  let source: EventSourceLike | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let hbTimer: ReturnType<typeof setInterval> | null = null
  let electionTimer: ReturnType<typeof setTimeout> | null = null
  let backoffMs = 1_200
  let lockAbort: AbortController | null = null
  let releaseLockHold: (() => void) | null = null
  let lastLeaderHbAt = 0

  const clearTimers = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (hbTimer !== null) {
      clearInterval(hbTimer)
      hbTimer = null
    }
    if (electionTimer !== null) {
      clearTimeout(electionTimer)
      electionTimer = null
    }
  }

  const closeSource = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (source) {
      try {
        source.close()
      } catch {
        // Ignore close failure
      }
      source = null
    }
  }

  const broadcast = (msg: ChannelWireMessage) => {
    if (!channel || stopped) return
    try {
      channel.postMessage(msg)
    } catch {
      // Ignore closed BroadcastChannel errors
    }
  }

  const emitState = (state: ConnectionState) => {
    options.onStateChange(state)
    if (leader) {
      broadcast({ type: 'sse-state', fromTabId: tabId, state })
    }
  }

  const openSseAsLeader = () => {
    if (stopped || !leader) return
    if (mode === 'direct_fallback' && env.isDocumentHidden()) {
      closeSource()
      return
    }
    closeSource()
    if (!env.isOnline()) {
      emitState('offline')
      return
    }
    const cursor = options.getCursor()
    const url = `${options.apiPrefix}/events?afterEventId=${encodeURIComponent(String(cursor))}`
    let es: EventSourceLike
    try {
      es = env.createEventSource(url)
    } catch {
      emitState('reconnecting')
      return
    }
    source = es
    es.onopen = () => {
      if (stopped || source !== es) return
      backoffMs = 1_200
      emitState('connected')
      options.onLeaderConnected?.()
    }
    const onMsg = (e: { data: string }) => {
      if (stopped || source !== es) return
      try {
        const parsed = JSON.parse(String(e.data)) as BoardEventRecord
        if (parsed && typeof parsed.eventId === 'number') {
          options.onEvent(parsed)
          broadcast({ type: 'sse-event', fromTabId: tabId, event: parsed })
        }
      } catch {
        // Ignore non-JSON heartbeat/comment frames
      }
    }
    es.onmessage = onMsg
    for (const evType of options.eventTypes) {
      es.addEventListener(evType, onMsg)
    }
    es.addEventListener('resync_required', () => {
      if (stopped || source !== es) return
      options.onResyncRequired()
      broadcast({ type: 'sse-resync', fromTabId: tabId })
    })
    es.onerror = () => {
      if (source !== es) return
      closeSource()
      if (stopped || !leader) return
      emitState(env.isOnline() ? 'reconnecting' : 'offline')
      const delay = backoffMs
      backoffMs = Math.min(Math.round(backoffMs * 1.8), 15_000)
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (!stopped && leader) openSseAsLeader()
      }, delay)
    }
  }

  const scheduleLeaseElection = (delayMs: number) => {
    if (stopped || mode !== 'broadcast_lease') return
    if (electionTimer !== null) clearTimeout(electionTimer)
    electionTimer = setTimeout(() => {
      electionTimer = null
      if (stopped || leader || mode !== 'broadcast_lease') return
      const elapsed = env.now() - lastLeaderHbAt
      if (lastLeaderHbAt === 0 || elapsed >= leaseTimeoutMs) {
        becomeBroadcastLeader()
      } else {
        scheduleLeaseElection(Math.max(50, leaseTimeoutMs - elapsed + Math.floor(env.random() * 400)))
      }
    }, delayMs)
  }

  const resignBroadcastLeader = () => {
    if (electionTimer !== null) {
      clearTimeout(electionTimer)
      electionTimer = null
    }
    if (!leader) return
    leader = false
    lastLeaderHbAt = 0
    if (hbTimer !== null) {
      clearInterval(hbTimer)
      hbTimer = null
    }
    closeSource()
    broadcast({ type: 'leader-resign', tabId })
  }

  const becomeBroadcastLeader = () => {
    if (stopped || leader) return
    leader = true
    lastLeaderHbAt = env.now()
    broadcast({ type: 'leader-hb', tabId, ts: lastLeaderHbAt })
    if (hbTimer !== null) clearInterval(hbTimer)
    hbTimer = setInterval(() => {
      if (stopped || !leader) return
      const nowTs = env.now()
      lastLeaderHbAt = nowTs
      broadcast({ type: 'leader-hb', tabId, ts: nowTs })
    }, heartbeatIntervalMs)
    openSseAsLeader()
  }

  const releaseWebLockLeadership = () => {
    if (lockAbort) {
      try {
        lockAbort.abort()
      } catch {
        // Ignore abort error
      }
      lockAbort = null
    }
    if (releaseLockHold) {
      const done = releaseLockHold
      releaseLockHold = null
      done()
    }
    leader = false
    closeSource()
  }

  const acquireWebLock = () => {
    if (stopped || mode !== 'web_locks') return
    const ac = new AbortController()
    lockAbort = ac
    void env
      .requestLock(lockName, { signal: ac.signal }, () => {
        if (stopped || ac.signal.aborted) return Promise.resolve()
        leader = true
        openSseAsLeader()
        return new Promise<void>((resolveHold) => {
          releaseLockHold = resolveHold
          ac.signal.addEventListener(
            'abort',
            () => {
              leader = false
              closeSource()
              if (releaseLockHold === resolveHold) releaseLockHold = null
              resolveHold()
            },
            { once: true },
          )
        })
      })
      .catch(() => {
        // Expected AbortError when releasing lock on pagehide/freeze/stop
      })
  }

  const handleChannelMessage = (ev: { data: unknown }) => {
    if (stopped) return
    const msg = ev.data as Partial<ChannelWireMessage> | null
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return

    if (msg.type === 'sse-event' && msg.fromTabId !== tabId && msg.event) {
      options.onEvent(msg.event)
      return
    }
    if (msg.type === 'sse-resync' && msg.fromTabId !== tabId) {
      options.onResyncRequired()
      return
    }
    if (msg.type === 'sse-state' && msg.fromTabId !== tabId && msg.state) {
      if (!leader) options.onStateChange(msg.state)
      return
    }
    if (mode !== 'broadcast_lease') return

    if (msg.type === 'leader-query' && msg.tabId !== tabId) {
      if (leader) {
        const nowTs = env.now()
        lastLeaderHbAt = nowTs
        broadcast({ type: 'leader-hb', tabId, ts: nowTs })
      }
      return
    }
    if (msg.type === 'leader-hb' && typeof msg.tabId === 'string' && msg.tabId !== tabId) {
      lastLeaderHbAt = env.now()
      if (leader && msg.tabId < tabId) {
        // Deterministic tie-break: smaller tabId wins leadership
        leader = false
        if (hbTimer !== null) {
          clearInterval(hbTimer)
          hbTimer = null
        }
        closeSource()
      }
      if (!leader) {
        scheduleLeaseElection(leaseTimeoutMs + Math.floor(env.random() * 600))
      }
      return
    }
    if (msg.type === 'leader-resign' && msg.tabId !== tabId && !leader) {
      lastLeaderHbAt = 0
      scheduleLeaseElection(Math.floor(env.random() * 40))
    }
  }

  const onPageHideOrFreeze: EventListener = () => {
    if (mode === 'web_locks') {
      releaseWebLockLeadership()
    } else if (mode === 'broadcast_lease') {
      resignBroadcastLeader()
    } else {
      closeSource()
    }
  }

  const resumeBroadcastLeaseIfNeeded = () => {
    if (stopped || mode !== 'broadcast_lease' || env.isDocumentHidden() || leader) return
    const initialJitter = Math.min(500, Math.max(80, Math.floor(heartbeatIntervalMs / 6)))
    scheduleLeaseElection(initialJitter + Math.floor(env.random() * 200))
    broadcast({ type: 'leader-query', tabId })
  }

  const onVisibilityChange: EventListener = () => {
    if (stopped) return
    if (mode === 'direct_fallback') {
      if (env.isDocumentHidden()) closeSource()
      else openSseAsLeader()
    } else if (mode === 'web_locks' && !env.isDocumentHidden() && !leader && !lockAbort) {
      acquireWebLock()
    } else if (mode === 'broadcast_lease' && !env.isDocumentHidden() && !leader) {
      resumeBroadcastLeaseIfNeeded()
    }
  }

  const onPageShow: EventListener = () => {
    if (stopped) return
    if (mode === 'direct_fallback') {
      if (!env.isDocumentHidden() && !source) openSseAsLeader()
    } else if (mode === 'web_locks' && !env.isDocumentHidden() && !leader && !lockAbort) {
      acquireWebLock()
    } else if (mode === 'broadcast_lease' && !env.isDocumentHidden() && !leader) {
      resumeBroadcastLeaseIfNeeded()
    }
  }

  const onOnline: EventListener = () => {
    if (stopped) return
    if (leader) {
      emitState('reconnecting')
      openSseAsLeader()
    }
  }

  const onOffline: EventListener = () => {
    if (stopped) return
    closeSource()
    emitState('offline')
  }

  return {
    mode,
    tabId,
    isLeader: () => leader,
    start() {
      if (started || stopped) return
      started = true
      if (channel) {
        channel.onmessage = handleChannelMessage
      }
      env.addWindowListener('pagehide', onPageHideOrFreeze)
      env.addWindowListener('pageshow', onPageShow)
      env.addWindowListener('beforeunload', onPageHideOrFreeze)
      env.addDocumentListener('freeze', onPageHideOrFreeze)
      env.addDocumentListener('visibilitychange', onVisibilityChange)
      env.addWindowListener('online', onOnline)
      env.addWindowListener('offline', onOffline)

      if (mode === 'web_locks') {
        acquireWebLock()
      } else if (mode === 'broadcast_lease') {
        const initialJitter = Math.min(500, Math.max(80, Math.floor(heartbeatIntervalMs / 6)))
        scheduleLeaseElection(initialJitter + Math.floor(env.random() * 200))
        broadcast({ type: 'leader-query', tabId })
      } else {
        leader = true
        if (!env.isDocumentHidden()) {
          openSseAsLeader()
        }
      }
    },
    reconnect() {
      if (stopped) return
      if (leader) {
        backoffMs = 1_200
        openSseAsLeader()
      }
    },
    stop() {
      if (stopped) return
      stopped = true
      env.removeWindowListener('pagehide', onPageHideOrFreeze)
      env.removeWindowListener('pageshow', onPageShow)
      env.removeWindowListener('beforeunload', onPageHideOrFreeze)
      env.removeDocumentListener('freeze', onPageHideOrFreeze)
      env.removeDocumentListener('visibilitychange', onVisibilityChange)
      env.removeWindowListener('online', onOnline)
      env.removeWindowListener('offline', onOffline)
      if (mode === 'web_locks') {
        releaseWebLockLeadership()
      } else if (mode === 'broadcast_lease') {
        resignBroadcastLeader()
      } else {
        leader = false
        closeSource()
      }
      clearTimers()
      if (channel) {
        channel.onmessage = null
        try {
          channel.close()
        } catch {
          // Ignore close error
        }
        channel = null
      }
    },
  }
}
