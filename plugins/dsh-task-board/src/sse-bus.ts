import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TaskBoardStore } from './store.js'
import { BoardDomainError, type BoardEventRecord } from './types.js'

export interface EventFilter {
  projectId?: string
  taskId?: string
}

export interface WaitForEventOptions {
  afterEventId: number
  timeoutMs?: number
  limit?: number
  filter?: EventFilter
  signal?: AbortSignal
}

export interface WaitForEventResult {
  timedOut: boolean
  latestEventId: number
  events: BoardEventRecord[]
}

export interface TaskBoardEventBusOptions {
  heartbeatMs?: number
  maxSseSubscribers?: number
  maxLongPollWaiters?: number
  maxBufferedBytes?: number
}

interface LiveSubscriber {
  filter?: EventFilter
  onEvent: (event: BoardEventRecord) => void
  onClose?: () => void
  onHeartbeat?: (ts: number) => void
}

const DEFAULT_MAX_SSE_SUBSCRIBERS = 32
const DEFAULT_MAX_LONG_POLL_WAITERS = 64
const DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024

function matchesFilter(event: BoardEventRecord, filter?: EventFilter): boolean {
  if (!filter) return true
  if (filter.projectId && event.projectId !== filter.projectId) return false
  if (filter.taskId && event.taskId !== filter.taskId) return false
  return true
}

export function formatSseFrame(event: BoardEventRecord): string {
  return `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

export function parseEventCursor(raw: string | string[] | null | undefined): number {
  const val = Array.isArray(raw) ? raw[0] : raw
  if (!val) return 0
  const parsed = Number.parseInt(val.trim(), 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Zero-polling Pub/Sub + HTTP SSE stream manager backed by `TaskBoardStore`'s
 * monotonic `eventId` log. Enforces bounded subscriber/waiter caps, 256 KiB slow-writer
 * eviction, a single shared heartbeat timer, and deterministic teardown on Cordis HMR unload.
 */
export class TaskBoardEventBus {
  private readonly store: TaskBoardStore
  private readonly heartbeatMs: number
  private readonly maxSseSubscribers: number
  private readonly maxLongPollWaiters: number
  private readonly maxBufferedBytes: number
  private readonly subscribers = new Set<LiveSubscriber>()
  private readonly sseSubscribers = new Set<LiveSubscriber>()
  private readonly longPollWaiters = new Set<LiveSubscriber>()
  private sharedHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(store: TaskBoardStore, options: TaskBoardEventBusOptions = {}) {
    this.store = store
    this.heartbeatMs = Math.max(1000, options.heartbeatMs ?? 15_000)
    this.maxSseSubscribers = Math.max(1, options.maxSseSubscribers ?? DEFAULT_MAX_SSE_SUBSCRIBERS)
    this.maxLongPollWaiters = Math.max(1, options.maxLongPollWaiters ?? DEFAULT_MAX_LONG_POLL_WAITERS)
    this.maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES)
    this.store.setEventListener((ev) => this.publish(ev))
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  get sseSubscriberCount(): number {
    return this.sseSubscribers.size
  }

  get longPollWaiterCount(): number {
    return this.longPollWaiters.size
  }

  private ensureSharedHeartbeat(): void {
    if (this.sharedHeartbeatTimer || this.sseSubscribers.size === 0 || this.disposed) return
    this.sharedHeartbeatTimer = setInterval(() => {
      const ts = Date.now()
      for (const sub of Array.from(this.sseSubscribers)) {
        try {
          sub.onHeartbeat?.(ts)
        } catch {
          sub.onClose?.()
        }
      }
      if (this.sseSubscribers.size === 0) {
        this.stopSharedHeartbeat()
      }
    }, this.heartbeatMs)
    this.sharedHeartbeatTimer.unref?.()
  }

  private stopSharedHeartbeat(): void {
    if (this.sharedHeartbeatTimer) {
      clearInterval(this.sharedHeartbeatTimer)
      this.sharedHeartbeatTimer = null
    }
  }

  publish(event: BoardEventRecord): void {
    if (this.disposed) return
    for (const sub of Array.from(this.subscribers)) {
      if (!matchesFilter(event, sub.filter)) continue
      try {
        sub.onEvent(event)
      } catch {
        // Isolate subscriber errors so one broken client never breaks others
      }
    }
  }

  subscribe(listener: (event: BoardEventRecord) => void, filter?: EventFilter): () => void {
    if (this.disposed) return () => {}
    const entry: LiveSubscriber = { filter, onEvent: listener }
    this.subscribers.add(entry)
    return () => {
      this.subscribers.delete(entry)
    }
  }

  /**
   * Zero-polling long-poll wait for external Agents / MCP clients:
   * returns immediately if persistent events already exist after `afterEventId`,
   * otherwise sleeps until a matching event commits or `timeoutMs` elapses.
   */
  waitForEvent(options: WaitForEventOptions): Promise<WaitForEventResult> {
    if (this.disposed) {
      return Promise.resolve({
        timedOut: true,
        latestEventId: 0,
        events: [],
      })
    }

    const immediate = this.store.listEventsAfter(options.afterEventId, {
      limit: options.limit ?? 100,
      projectId: options.filter?.projectId,
      taskId: options.filter?.taskId,
    })
    if (immediate.length > 0) {
      return Promise.resolve({
        timedOut: false,
        latestEventId: immediate[immediate.length - 1]!.eventId,
        events: immediate,
      })
    }

    if (this.longPollWaiters.size >= this.maxLongPollWaiters) {
      return Promise.reject(
        new BoardDomainError(
          'CONFLICT',
          `Too many concurrent long-poll waiters (limit: ${this.maxLongPollWaiters})`,
          503,
        ),
      )
    }

    const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? 25_000, 300_000))
    return new Promise<WaitForEventResult>((resolve) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        this.subscribers.delete(sub)
        this.longPollWaiters.delete(sub)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const finish = (res: WaitForEventResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(res)
      }
      const onAbort = () => {
        finish({
          timedOut: true,
          latestEventId: this.safeLatestEventId(),
          events: [],
        })
      }
      const sub: LiveSubscriber = {
        filter: options.filter,
        onEvent: (event) => {
          if (event.eventId <= options.afterEventId) return
          finish({
            timedOut: false,
            latestEventId: event.eventId,
            events: [event],
          })
        },
        onClose: () => {
          finish({
            timedOut: true,
            latestEventId: this.safeLatestEventId(),
            events: [],
          })
        },
      }
      const timer = setTimeout(() => {
        finish({
          timedOut: true,
          latestEventId: this.safeLatestEventId(),
          events: [],
        })
      }, timeoutMs)
      timer.unref?.()

      this.subscribers.add(sub)
      this.longPollWaiters.add(sub)
      if (options.signal?.aborted) {
        onAbort()
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Attaches a standard HTTP SSE response with cursor replay (`Last-Event-ID` or
   * `?afterEventId=`) + live deduplicated push + slow-writer eviction + single shared heartbeat.
   */
  attachSseStream(
    req: IncomingMessage,
    res: ServerResponse,
    options: { afterEventId?: number; filter?: EventFilter } = {},
  ): () => void {
    if (this.disposed) {
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify({ ok: false, error: 'event bus disposed' }))
      return () => {}
    }

    if (this.sseSubscribers.size >= this.maxSseSubscribers) {
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(
        JSON.stringify({
          ok: false,
          code: 'CONFLICT',
          error: `SSE subscriber limit (${this.maxSseSubscribers}) reached`,
        }),
      )
      return () => {}
    }

    const headerCursor = parseEventCursor(req.headers['last-event-id'])
    const cursor = options.afterEventId && options.afterEventId > 0 ? options.afterEventId : headerCursor

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()

    let lastSentId = cursor
    let closed = false
    const bufferedDuringReplay: BoardEventRecord[] = []
    let replaying = true

    const isSlowWriter = (): boolean => {
      const queued = typeof res.writableLength === 'number' ? res.writableLength : 0
      return queued > this.maxBufferedBytes
    }

    const safeWrite = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) return false
      if (isSlowWriter()) {
        detach()
        return false
      }
      try {
        res.write(chunk)
        if (isSlowWriter()) {
          detach()
          return false
        }
        return true
      } catch {
        detach()
        return false
      }
    }

    const writeEvent = (ev: BoardEventRecord) => {
      if (closed || res.writableEnded || res.destroyed) return
      if (ev.eventId <= lastSentId) return
      lastSentId = ev.eventId
      safeWrite(formatSseFrame(ev))
    }

    const sub: LiveSubscriber = {
      filter: options.filter,
      onEvent: (ev) => {
        if (replaying) {
          bufferedDuringReplay.push(ev)
        } else {
          writeEvent(ev)
        }
      },
      onHeartbeat: (ts) => {
        safeWrite(`: heartbeat ${ts}\n\n`)
      },
      onClose: () => detach(),
    }

    const detach = () => {
      if (closed) return
      closed = true
      this.subscribers.delete(sub)
      this.sseSubscribers.delete(sub)
      if (this.sseSubscribers.size === 0) {
        this.stopSharedHeartbeat()
      }
      req.off('close', detach)
      req.off('error', detach)
      res.off('close', detach)
      res.off('error', detach)
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end()
        } catch {
          // Ignore close errors
        }
      }
    }

    this.subscribers.add(sub)
    this.sseSubscribers.add(sub)
    this.ensureSharedHeartbeat()
    req.once('close', detach)
    req.once('error', detach)
    res.once('close', detach)
    res.once('error', detach)

    // Replay backlog synchronously from SQLite before flushing live buffer
    safeWrite(`: connected latest=${this.store.getLatestEventId()}\n\n`)
    const minRetained = this.store.getMinRetainedEventId()
    if (cursor > 0 && minRetained > 1 && cursor < minRetained - 1) {
      safeWrite(
        `event: resync_required\ndata: ${JSON.stringify({ reason: 'cursor_pruned', minRetainedEventId: minRetained })}\n\n`,
      )
    }

    const backlog = this.store.listEventsAfter(cursor, {
      limit: 500,
      projectId: options.filter?.projectId,
      taskId: options.filter?.taskId,
    })
    for (const ev of backlog) {
      writeEvent(ev)
    }
    replaying = false
    for (const ev of bufferedDuringReplay) {
      writeEvent(ev)
    }
    bufferedDuringReplay.length = 0

    return detach
  }

  disposeAll(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopSharedHeartbeat()
    this.store.setEventListener(undefined)
    for (const sub of Array.from(this.subscribers)) {
      try {
        sub.onClose?.()
      } catch {
        // Ignore teardown errors
      }
    }
    this.subscribers.clear()
    this.sseSubscribers.clear()
    this.longPollWaiters.clear()
  }

  private safeLatestEventId(): number {
    try {
      return this.store.getLatestEventId()
    } catch {
      return 0
    }
  }
}
