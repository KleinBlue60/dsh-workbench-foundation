import { EventEmitter } from 'node:events'
import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  createTaskBoardHttpHandler,
} from '../src/index.js'
import {
  createSseLeaderController,
  type BroadcastChannelLike,
  type EventSourceLike,
} from '../src/client/sse-leader.js'
import type { BoardEventRecord, BoardEventType, ConnectionState } from '../src/types.js'

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
})

describe('Store CAS, Silent Heartbeats, Event Retention, Health Metrics & Preview Debounce', () => {
  it('enforces claimTask CAS, silences identical heartbeats, prunes board_events, and caches health metrics', () => {
    let now = 10_000_000
    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    cleanupFns.push(() => store.close())

    const proj = store.createProject({ name: 'Perf', rootPath: '/repo/perf' })
    const task = store.createTask({ projectId: proj.id, title: 'CAS task' })
    store.lockSpec({ taskId: task.id, specText: 'v1', autoQueue: true })

    // Claim by node-A succeeds; concurrent/conflicting claim by node-B rejected with 409 CONFLICT
    store.claimTask({ taskId: task.id, nodeId: 'node-A', expectedSpecVersion: 1 })
    expect(() =>
      store.claimTask({ taskId: task.id, nodeId: 'node-B', expectedSpecVersion: 1 }),
    ).toThrow(/already claimed by node "node-A"/i)
    // Idempotent re-claim by same owner node-A succeeds
    expect(store.claimTask({ taskId: task.id, nodeId: 'node-A', expectedSpecVersion: 1 }).claimedByNodeId).toBe('node-A')

    // Silent heartbeats: 50 identical heartbeats emit ONLY 1 node.upserted event!
    const beforeHb = store.getLatestEventId()
    for (let i = 0; i < 50; i += 1) {
      now += 15_000
      store.upsertNode({
        id: 'node-A',
        displayName: 'Node A',
        kind: 'dsh_local',
        connState: 'active_online',
        loadState: 'idle',
        verifiedCapabilities: ['code_edit'],
        lastHeartbeatAt: now,
      })
    }
    const hbEvents = store.listEventsAfter(beforeHb).filter((e) => e.type === 'node.upserted')
    expect(hbEvents.length).toBe(1)

    // Actual semantic change (loadState -> busy) DOES emit node.upserted
    now += 1_000
    store.upsertNode({
      id: 'node-A',
      displayName: 'Node A',
      kind: 'dsh_local',
      connState: 'active_online',
      loadState: 'busy',
      verifiedCapabilities: ['code_edit'],
      lastHeartbeatAt: now,
    })
    expect(store.listEventsAfter(beforeHb).filter((e) => e.type === 'node.upserted').length).toBe(2)

    // Health metrics reflect single-query counts and invalidate after writes
    const h1 = store.getHealthMetrics()
    expect(h1.nodes).toBe(1)
    expect(h1.projects).toBe(1)
    expect(h1.tasks).toBe(1)
    expect(h1.outbox.pending).toBe(1)

    // Prune board events via indexed ORDER BY created_at ASC, event_id ASC
    const totalBefore = store.listEventsAfter(0, { limit: 1000 }).length
    const pruned = store.pruneBoardEvents(0, 2)
    expect(pruned.deletedCount).toBe(totalBefore - 2)
    expect(pruned.minRetainedEventId).toBeGreaterThan(1)
  })

  it('debounces PreviewManager last_accessed_at DB writes to <= 1 per 30s with capTokenHash cache', async () => {
    let now = 20_000_000
    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    const proj = store.createProject({ name: 'PvPerf', rootPath: '/repo/pvperf' })
    const task = store.createTask({ projectId: proj.id, title: 'Preview Perf' })
    const pm = new PreviewManager(store, { now: () => now })
    cleanupFns.push(async () => {
      await pm.stop()
      store.close()
    })

    const reg = await pm.registerPreview({ taskId: task.id, kind: 'web_app', port: 4500 })
    const origWriteTx = store.writeControlTx.bind(store)
    let dbWriteCount = 0
    store.writeControlTx = (<T>(fn: Parameters<typeof store.writeControlTx<T>>[0]) => {
      dbWriteCount += 1
      return origWriteTx(fn)
    }) as typeof store.writeControlTx

    // 40 rapid static asset requests within 1 second -> at most 1 DB write!
    for (let i = 0; i < 40; i += 1) {
      now += 20
      const resolved = pm.resolveActiveByToken(reg.capToken)
      expect(resolved?.id).toBe(reg.preview.id)
    }
    expect(dbWriteCount).toBe(1)

    // After 31 seconds elapse, next request flushes 1 more DB write
    now += 31_000
    pm.resolveActiveByToken(reg.capToken)
    expect(dbWriteCount).toBe(2)
  })
})

describe('SSE Bus Caps, Slow-Writer Eviction & Resync Required', () => {
  it('enforces maxSseSubscribers, maxLongPollWaiters, slow-writer eviction, and resync_required on pruned cursor', async () => {
    let now = 30_000_000
    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    const bus = new TaskBoardEventBus(store, {
      heartbeatMs: 60_000,
      maxSseSubscribers: 2,
      maxLongPollWaiters: 2,
      maxBufferedBytes: 64,
    })
    cleanupFns.push(() => {
      bus.disposeAll()
      store.close()
    })

    const makeFakeReqRes = (writableLength = 0) => {
      const req = new EventEmitter() as unknown as http.IncomingMessage
      req.headers = {}
      const chunks: string[] = []
      let status = 0
      const res = new EventEmitter() as unknown as http.ServerResponse & {
        writableLength: number
        writableEnded: boolean
        destroyed: boolean
      }
      res.writableLength = writableLength
      res.writableEnded = false
      res.destroyed = false
      res.writeHead = ((s: number) => {
        status = s
        return res
      }) as unknown as http.ServerResponse['writeHead']
      res.write = ((chunk: string | Buffer) => {
        chunks.push(String(chunk))
        return true
      }) as unknown as http.ServerResponse['write']
      res.end = ((chunk?: string | Buffer) => {
        if (chunk) chunks.push(String(chunk))
        res.writableEnded = true
        return res
      }) as unknown as http.ServerResponse['end']
      return { req, res, getStatus: () => status, getOutput: () => chunks.join('') }
    }

    // Attach 2 SSE streams -> 3rd gets 503
    const c1 = makeFakeReqRes(0)
    const c2 = makeFakeReqRes(0)
    const c3 = makeFakeReqRes(0)
    const d1 = bus.attachSseStream(c1.req, c1.res)
    const d2 = bus.attachSseStream(c2.req, c2.res)
    bus.attachSseStream(c3.req, c3.res)
    expect(c1.getStatus()).toBe(200)
    expect(c2.getStatus()).toBe(200)
    expect(c3.getStatus()).toBe(503)
    expect(bus.sseSubscriberCount).toBe(2)

    // Slow writer (> maxBufferedBytes) evicted automatically on next event
    c1.res.writableLength = 128
    const proj = store.createProject({ name: 'SSECap', rootPath: '/repo/ssecap' })
    expect(bus.sseSubscriberCount).toBe(1)
    expect(c1.res.writableEnded).toBe(true)
    d1()
    d2()

    // Long-poll cap rejects 3rd concurrent waiter
    const cursor = store.getLatestEventId()
    const ac = new AbortController()
    const w1 = bus.waitForEvent({ afterEventId: cursor, timeoutMs: 5000, signal: ac.signal })
    const w2 = bus.waitForEvent({ afterEventId: cursor, timeoutMs: 5000, signal: ac.signal })
    await expect(
      bus.waitForEvent({ afterEventId: cursor, timeoutMs: 5000, signal: ac.signal }),
    ).rejects.toMatchObject({ httpStatus: 503 })
    ac.abort()
    await Promise.all([w1, w2])

    // Prune events and attach SSE with old cursor -> emits resync_required
    for (let i = 0; i < 5; i += 1) {
      now += 1000
      store.createTask({ projectId: proj.id, title: `T${i}` })
    }
    store.pruneBoardEvents(0, 2)
    const staleClient = makeFakeReqRes(0)
    const dStale = bus.attachSseStream(staleClient.req, staleClient.res, { afterEventId: 1 })
    expect(staleClient.getOutput()).toContain('event: resync_required')
    dStale()

    // Health endpoint exposes schemaVersion=5, pendingCleanups, outbox
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const healthReq = new EventEmitter() as unknown as http.IncomingMessage
    healthReq.method = 'GET'
    healthReq.url = '/api/task-board/health'
    healthReq.headers = {}
    const healthMock = makeFakeReqRes(0)
    await handler(healthReq, healthMock.res)
    const healthJson = JSON.parse(healthMock.getOutput()) as Record<string, unknown>
    expect(healthJson.schemaVersion).toBe(5)
    expect(healthJson.pendingCleanups).toBe(0)
    expect(healthJson.outbox).toEqual({ pending: 0, failed: 0, sent: 0 })
  })
})

describe('Frontend Dual-Mode Zero-Crash Single-Leader SSE (src/client/sse-leader.ts)', () => {
  function createMockBusAndSources() {
    const channels: Array<{ bc: BroadcastChannelLike }> = []
    const openedSources: Array<{
      url: string
      closed: boolean
      es: EventSourceLike
      triggerOpen: () => void
      triggerEvent: (type: string, data: unknown) => void
    }> = []

    const createBroadcastChannel = (): BroadcastChannelLike => {
      const entry: { bc: BroadcastChannelLike } = {
        bc: {
          onmessage: null,
          postMessage(msg: unknown) {
            for (const peer of channels) {
              if (peer !== entry && peer.bc.onmessage) {
                peer.bc.onmessage({ data: msg })
              }
            }
          },
          close() {
            const idx = channels.indexOf(entry)
            if (idx >= 0) channels.splice(idx, 1)
          },
        },
      }
      channels.push(entry)
      return entry.bc
    }

    const createEventSource = (url: string): EventSourceLike => {
      const listeners = new Map<string, Array<(ev: { data: string }) => void>>()
      const rec = {
        url,
        closed: false,
        es: null as unknown as EventSourceLike,
        triggerOpen: () => rec.es.onopen?.(),
        triggerEvent: (type: string, data: unknown) => {
          const payload = { data: JSON.stringify(data) }
          for (const fn of listeners.get(type) ?? []) fn(payload)
        },
      }
      rec.es = {
        onopen: null,
        onmessage: null,
        onerror: null,
        addEventListener(type, fn) {
          const arr = listeners.get(type) ?? []
          arr.push(fn)
          listeners.set(type, arr)
        },
        close() {
          rec.closed = true
        },
      }
      openedSources.push(rec)
      return rec.es
    }

    return { createBroadcastChannel, createEventSource, openedSources }
  }

  it('Mode 1 (web_locks Secure Context): shares 1 EventSource, fans out events, and releases lock on pagehide', async () => {
    const { createBroadcastChannel, createEventSource, openedSources } = createMockBusAndSources()
    const eventTypes: BoardEventType[] = ['task.created']
    const tab1Win = new Map<string, Set<EventListener>>()
    const tab2Win = new Map<string, Set<EventListener>>()

    // Simple FIFO in-memory navigator.locks mock
    let locked = false
    const waiters: Array<() => void> = []
    const requestLock = async (
      _name: string,
      opts: { signal?: AbortSignal },
      cb: () => Promise<void>,
    ) => {
      if (locked) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error('Aborted'))
          opts.signal?.addEventListener('abort', onAbort, { once: true })
          waiters.push(() => {
            opts.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      locked = true
      try {
        await cb()
      } finally {
        locked = false
        const next = waiters.shift()
        if (next) next()
      }
    }

    const makeWinEnv = (map: Map<string, Set<EventListener>>, tabId: string) => ({
      hasWebLocks: true,
      requestLock,
      createBroadcastChannel,
      createEventSource,
      isOnline: () => true,
      isDocumentHidden: () => false,
      addWindowListener: (t: string, h: EventListener) => {
        if (!map.has(t)) map.set(t, new Set())
        map.get(t)!.add(h)
      },
      removeWindowListener: (t: string, h: EventListener) => map.get(t)?.delete(h),
      addDocumentListener: () => {},
      removeDocumentListener: () => {},
      tabId,
    })

    const received1: BoardEventRecord[] = []
    const received2: BoardEventRecord[] = []
    const states2: ConnectionState[] = []

    const ctrl1 = createSseLeaderController({
      apiPrefix: '/api/task-board',
      eventTypes,
      getCursor: () => 0,
      onEvent: (e) => received1.push(e),
      onResyncRequired: () => {},
      onStateChange: () => {},
      env: makeWinEnv(tab1Win, 'tab-1'),
    })
    const ctrl2 = createSseLeaderController({
      apiPrefix: '/api/task-board',
      eventTypes,
      getCursor: () => 0,
      onEvent: (e) => received2.push(e),
      onResyncRequired: () => {},
      onStateChange: (s) => states2.push(s),
      env: makeWinEnv(tab2Win, 'tab-2'),
    })
    cleanupFns.push(() => {
      ctrl1.stop()
      ctrl2.stop()
    })

    expect(ctrl1.mode).toBe('web_locks')
    ctrl1.start()
    ctrl2.start()
    await Promise.resolve()

    expect(ctrl1.isLeader()).toBe(true)
    expect(ctrl2.isLeader()).toBe(false)
    expect(openedSources.length).toBe(1)

    // Leader emits event -> follower receives via BroadcastChannel
    openedSources[0]!.triggerOpen()
    openedSources[0]!.triggerEvent('task.created', {
      eventId: 7,
      type: 'task.created',
      projectId: 'p1',
      taskId: 't1',
      specVersion: 0,
      payload: {},
      createdAt: 100,
    })
    expect(received1.map((e) => e.eventId)).toEqual([7])
    expect(received2.map((e) => e.eventId)).toEqual([7])
    expect(states2).toContain('connected')

    // Fire pagehide on tab 1 -> lock released and tab 2 seamlessly becomes leader
    for (const h of tab1Win.get('pagehide') ?? []) h({} as Event)
    await new Promise((r) => setTimeout(r, 10))
    expect(ctrl1.isLeader()).toBe(false)
    expect(ctrl2.isLeader()).toBe(true)
    expect(openedSources[0]!.closed).toBe(true)
    expect(openedSources.length).toBe(2)
  })

  it('Mode 2 (broadcast_lease LAN HTTP, navigator.locks === undefined) & Mode 3 (direct_fallback pausing on hidden)', () => {
    vi.useFakeTimers()
    const { createBroadcastChannel, createEventSource, openedSources } = createMockBusAndSources()
    const eventTypes: BoardEventType[] = ['task.created']
    const winA = new Map<string, Set<EventListener>>()
    const winB = new Map<string, Set<EventListener>>()

    const makeLanEnv = (map: Map<string, Set<EventListener>>, tabId: string) => ({
      hasWebLocks: false,
      createBroadcastChannel,
      createEventSource,
      isOnline: () => true,
      isDocumentHidden: () => false,
      addWindowListener: (t: string, h: EventListener) => {
        if (!map.has(t)) map.set(t, new Set())
        map.get(t)!.add(h)
      },
      removeWindowListener: (t: string, h: EventListener) => map.get(t)?.delete(h),
      addDocumentListener: () => {},
      removeDocumentListener: () => {},
      now: () => Date.now(),
      random: () => 0.1,
      tabId,
    })

    const receivedB: BoardEventRecord[] = []
    const tabA = createSseLeaderController({
      apiPrefix: '/api/task-board',
      eventTypes,
      getCursor: () => 0,
      onEvent: () => {},
      onResyncRequired: () => {},
      onStateChange: () => {},
      heartbeatIntervalMs: 3_000,
      leaseTimeoutMs: 7_000,
      env: makeLanEnv(winA, 'tab-a'),
    })
    const tabB = createSseLeaderController({
      apiPrefix: '/api/task-board',
      eventTypes,
      getCursor: () => 0,
      onEvent: (e) => receivedB.push(e),
      onResyncRequired: () => {},
      onStateChange: () => {},
      heartbeatIntervalMs: 3_000,
      leaseTimeoutMs: 7_000,
      env: makeLanEnv(winB, 'tab-b'),
    })
    cleanupFns.push(() => {
      tabA.stop()
      tabB.stop()
    })

    expect(tabA.mode).toBe('broadcast_lease')
    tabA.start()
    vi.advanceTimersByTime(600)
    expect(tabA.isLeader()).toBe(true)
    expect(openedSources.length).toBe(1)

    tabB.start()
    vi.advanceTimersByTime(3_000) // tabA sends heartbeat -> tabB stays follower
    expect(tabB.isLeader()).toBe(false)
    expect(openedSources.length).toBe(1)

    openedSources[0]!.triggerEvent('task.created', {
      eventId: 11,
      type: 'task.created',
      projectId: 'p1',
      taskId: 't11',
      specVersion: 0,
      payload: {},
      createdAt: 200,
    })
    expect(receivedB.map((e) => e.eventId)).toEqual([11])

    // tabA resigns via pagehide -> tabB takes over in < 50ms
    for (const h of winA.get('pagehide') ?? []) h({} as Event)
    vi.advanceTimersByTime(50)
    expect(tabA.isLeader()).toBe(false)
    expect(tabB.isLeader()).toBe(true)
    expect(openedSources.length).toBe(2)

    // Mode 3: direct_fallback without BroadcastChannel pauses on document.hidden
    let hidden = false
    const docListeners = new Map<string, Set<EventListener>>()
    const direct = createSseLeaderController({
      apiPrefix: '/api/task-board',
      eventTypes,
      getCursor: () => 0,
      onEvent: () => {},
      onResyncRequired: () => {},
      onStateChange: () => {},
      env: {
        hasWebLocks: false,
        createBroadcastChannel: () => null,
        createEventSource,
        isOnline: () => true,
        isDocumentHidden: () => hidden,
        addWindowListener: () => {},
        removeWindowListener: () => {},
        addDocumentListener: (t, h) => {
          if (!docListeners.has(t)) docListeners.set(t, new Set())
          docListeners.get(t)!.add(h)
        },
        removeDocumentListener: (t, h) => docListeners.get(t)?.delete(h),
        tabId: 'direct-1',
      },
    })
    cleanupFns.push(() => direct.stop())

    expect(direct.mode).toBe('direct_fallback')
    direct.start()
    expect(openedSources.length).toBe(3)
    hidden = true
    for (const h of docListeners.get('visibilitychange') ?? []) h({} as Event)
    expect(openedSources[2]!.closed).toBe(true)
    hidden = false
    for (const h of docListeners.get('visibilitychange') ?? []) h({} as Event)
    expect(openedSources.length).toBe(4)
  })

  it('Mode 2 (broadcast_lease) recovers leadership on visibilitychange/pageshow after pagehide/freeze (P1-5)', () => {
    vi.useFakeTimers()
    const { createBroadcastChannel, createEventSource, openedSources } = createMockBusAndSources()
    const eventTypes: BoardEventType[] = ['task.created']
    const winListeners = new Map<string, Set<EventListener>>()
    const docListeners = new Map<string, Set<EventListener>>()
    let hidden = false

    const soloTab = createSseLeaderController({
      apiPrefix: '/api/task-board',
      eventTypes,
      getCursor: () => 0,
      onEvent: () => {},
      onResyncRequired: () => {},
      onStateChange: () => {},
      heartbeatIntervalMs: 3_000,
      leaseTimeoutMs: 7_000,
      env: {
        hasWebLocks: false,
        createBroadcastChannel,
        createEventSource,
        isOnline: () => true,
        isDocumentHidden: () => hidden,
        addWindowListener: (t, h) => {
          if (!winListeners.has(t)) winListeners.set(t, new Set())
          winListeners.get(t)!.add(h)
        },
        removeWindowListener: (t, h) => winListeners.get(t)?.delete(h),
        addDocumentListener: (t, h) => {
          if (!docListeners.has(t)) docListeners.set(t, new Set())
          docListeners.get(t)!.add(h)
        },
        removeDocumentListener: (t, h) => docListeners.get(t)?.delete(h),
        now: () => Date.now(),
        random: () => 0.1,
        tabId: 'mobile-tab-1',
      },
    })
    cleanupFns.push(() => soloTab.stop())

    expect(soloTab.mode).toBe('broadcast_lease')
    soloTab.start()
    vi.advanceTimersByTime(600)
    expect(soloTab.isLeader()).toBe(true)
    expect(openedSources.length).toBe(1)

    // Simulate mobile pagehide -> leadership resigned & SSE closed
    hidden = true
    for (const h of winListeners.get('pagehide') ?? []) h({} as Event)
    expect(soloTab.isLeader()).toBe(false)
    expect(openedSources[0]!.closed).toBe(true)

    // Resume via visibilitychange -> re-elects leader and reopens SSE!
    hidden = false
    for (const h of docListeners.get('visibilitychange') ?? []) h({} as Event)
    vi.advanceTimersByTime(600)
    expect(soloTab.isLeader()).toBe(true)
    expect(openedSources.length).toBe(2)

    // Simulate browser freeze -> leadership resigned & SSE closed
    hidden = true
    for (const h of docListeners.get('freeze') ?? []) h({} as Event)
    expect(soloTab.isLeader()).toBe(false)
    expect(openedSources[1]!.closed).toBe(true)

    // Resume via pageshow -> re-elects leader and reopens SSE!
    hidden = false
    for (const h of winListeners.get('pageshow') ?? []) h({} as Event)
    vi.advanceTimersByTime(600)
    expect(soloTab.isLeader()).toBe(true)
    expect(openedSources.length).toBe(3)
  })
})
