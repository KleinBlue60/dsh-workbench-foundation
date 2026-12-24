import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TaskBoardStore } from './store.js'
import type { BoardEventRecord } from './types.js'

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
}

interface LiveSubscriber {
  filter?: EventFilter
  onEvent: (event: BoardEventRecord) => void
  onClose?: () => void
}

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
 * monotonic `eventId` log. Guarantees ordered replay + live deduplication and
 * deterministic cleanup on disconnect or Cordis HMR unload.
 */
export class TaskBoardEventBus {
  private readonly store: TaskBoardStore
  private readonly heartbeatMs: number
  private readonly subscribers = new Set<LiveSubscriber>()
  private disposed = false

  constructor(store: TaskBoardStore, options: TaskBoardEventBusOptions = {}) {
    this.store = store
    this.heartbeatMs = Math.max(1000, options.heartbeatMs ?? 15_000)
    this.store.setEventListener((ev) => this.publish(ev))
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  publish(event: BoardEventRecord): void {
    if (this.disposed) return
    for (const sub of this.subscribers) {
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

    const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? 25_000, 300_000))
    return new Promise<WaitForEventResult>((resolve) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        this.subscribers.delete(sub)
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
      if (options.signal?.aborted) {
        onAbort()
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Attaches a standard HTTP SSE response with cursor replay (`Last-Event-ID` or
   * `?afterEventId=`) + live deduplicated push + `Cache-Control: no-cache, no-store, no-transform`.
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

    const writeEvent = (ev: BoardEventRecord) => {
      if (closed || res.writableEnded || res.destroyed) return
      if (ev.eventId <= lastSentId) return
      lastSentId = ev.eventId
      try {
        res.write(formatSseFrame(ev))
      } catch {
        detach()
      }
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
      onClose: () => detach(),
    }

    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        detach()
        return
      }
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`)
      } catch {
        detach()
      }
    }, this.heartbeatMs)
    heartbeat.unref?.()

    const detach = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      this.subscribers.delete(sub)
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
    req.once('close', detach)
    req.once('error', detach)
    res.once('close', detach)
    res.once('error', detach)

    // Replay backlog synchronously from SQLite before flushing live buffer
    res.write(`: connected latest=${this.store.getLatestEventId()}\n\n`)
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
    this.store.setEventListener(undefined)
    for (const sub of Array.from(this.subscribers)) {
      try {
        sub.onClose?.()
      } catch {
        // Ignore teardown errors
      }
    }
    this.subscribers.clear()
  }

  private safeLatestEventId(): number {
    try {
      return this.store.getLatestEventId()
    } catch {
      return 0
    }
  }
}
