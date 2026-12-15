import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { createWorkbenchClient, type CreateWorkbenchClientOptions } from '../src/client.js'
import type { WorkbenchHostClient } from '../src/types.js'

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  static instances: FakeWebSocket[] = []
  static replyToPing = true
  static autoOpen = true
  static stallOnClose = false

  readonly url: string
  readyState = FakeWebSocket.CONNECTING
  sent: string[] = []
  closeCalls: Array<{ code?: number; reason?: string }> = []
  stallOnClose = FakeWebSocket.stallOnClose
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
    if (FakeWebSocket.autoOpen) {
      queueMicrotask(() => {
        this.open()
      })
    }
  }

  open() {
    if (this.readyState !== FakeWebSocket.CONNECTING) return
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  serverSend(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  serverDrop() {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }

  finishClose() {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }

  send(data: string) {
    this.sent.push(data)
    try {
      const parsed = JSON.parse(data) as { type?: string }
      if (parsed.type === 'ping' && FakeWebSocket.replyToPing) {
        queueMicrotask(() => {
          if (this.readyState === FakeWebSocket.OPEN) {
            this.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: Date.now() }) })
          }
        })
      }
    } catch {
      // ignore
    }
  }

  close(code?: number, reason?: string) {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.closeCalls.push({ code, reason })
    if (this.stallOnClose) {
      this.readyState = FakeWebSocket.CLOSING
      return
    }
    this.readyState = FakeWebSocket.CLOSED
    queueMicrotask(() => {
      this.onclose?.()
    })
  }
}

class MockEventTarget {
  private listeners = new Map<string, Set<() => void>>()

  addEventListener(event: string, listener: () => void) {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }

  removeEventListener(event: string, listener: () => void) {
    this.listeners.get(event)?.delete(listener)
  }

  dispatch(event: string) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener()
    }
  }

  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0
  }
}

describe('client-sdk WebSocket liveness & half-open recovery', () => {
  const originalWs = globalThis.WebSocket
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  const createdClients: WorkbenchHostClient[] = []

  const makeClient = (overrides: Partial<CreateWorkbenchClientOptions> = {}) => {
    const client = createWorkbenchClient({
      wsUrl: 'ws://127.0.0.1:3090/ws',
      theme: {
        mode: ref('light'),
        resolved: ref('light'),
        codeFontSize: ref(13),
        setMode() {},
        setCodeFontSize() {},
      },
      ...overrides,
    })
    createdClients.push(client)
    return client
  }

  const installMockDom = (visibilityState: 'visible' | 'hidden' = 'visible') => {
    const win = new MockEventTarget()
    const doc = Object.assign(new MockEventTarget(), { visibilityState })
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true })
    return { win, doc }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    FakeWebSocket.instances = []
    FakeWebSocket.replyToPing = true
    FakeWebSocket.autoOpen = true
    FakeWebSocket.stallOnClose = false
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  })

  afterEach(() => {
    while (createdClients.length > 0) {
      createdClients.pop()?.disconnect()
    }
    FakeWebSocket.instances = []
    FakeWebSocket.replyToPing = true
    FakeWebSocket.autoOpen = true
    FakeWebSocket.stallOnClose = false
    globalThis.WebSocket = originalWs
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true })
    Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true })
    vi.useRealTimers()
  })

  it('tears down a half-open CLOSING socket immediately on pong timeout and reconnects', async () => {
    FakeWebSocket.replyToPing = false
    FakeWebSocket.stallOnClose = true

    const client = makeClient({
      heartbeatIntervalMs: 60,
      pongTimeoutMs: 60,
      reconnectBaseMs: 50,
    })

    client.connect()
    await vi.advanceTimersByTimeAsync(0)
    const s1 = FakeWebSocket.instances[0]
    expect(client.connected.value).toBe(true)

    const pendingRpc = expect(client.rpc('test.hang')).rejects.toThrow('Heartbeat pong timeout')

    // At 60ms heartbeat fires ping; at 120ms pongTimer expires while close() stalls in CLOSING
    await vi.advanceTimersByTimeAsync(120)
    await pendingRpc

    expect(s1.closeCalls).toEqual([{ code: 4000, reason: 'Heartbeat pong timeout' }])
    expect(s1.readyState).toBe(FakeWebSocket.CLOSING)
    expect(client.connected.value).toBe(false)
    expect(client.connecting.value).toBe(false)

    // Reconnect starts after 50ms even though S1 never fired onclose
    FakeWebSocket.replyToPing = true
    await vi.advanceTimersByTimeAsync(50)

    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(client.connected.value).toBe(true)

    // Late S1.onclose is ignored and does not disrupt S2
    s1.finishClose()
    expect(client.connected.value).toBe(true)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('tears down an existing CLOSING socket when connect() replaces it and rejects pending RPCs', async () => {
    const client = makeClient({
      heartbeatIntervalMs: 1000,
      pongTimeoutMs: 1000,
      reconnectBaseMs: 500,
    })

    client.connect()
    await vi.advanceTimersByTimeAsync(0)
    const s1 = FakeWebSocket.instances[0]
    expect(client.connected.value).toBe(true)

    const pendingRpc = expect(client.rpc('test.replaced')).rejects.toThrow('WebSocket replaced')

    // Simulate S1 stuck in CLOSING before onclose fires
    s1.readyState = FakeWebSocket.CLOSING
    FakeWebSocket.autoOpen = false

    client.connect()
    await pendingRpc

    expect(FakeWebSocket.instances).toHaveLength(2)
    const s2 = FakeWebSocket.instances[1]
    expect(client.connected.value).toBe(false)
    expect(client.connecting.value).toBe(true)

    // Late S1.onclose must not touch S2
    s1.finishClose()
    expect(client.connecting.value).toBe(true)

    s2.open()
    expect(client.connected.value).toBe(true)
    expect(client.connecting.value).toBe(false)
  })

  it('cancels pongTimer when a pong frame arrives so the connection stays open', async () => {
    FakeWebSocket.replyToPing = false

    const client = makeClient({
      heartbeatIntervalMs: 100,
      pongTimeoutMs: 80,
      reconnectBaseMs: 50,
    })

    client.connect()
    await vi.advanceTimersByTimeAsync(0)
    const s1 = FakeWebSocket.instances[0]

    // Heartbeat fires at 100ms
    await vi.advanceTimersByTimeAsync(100)
    expect(s1.sent.some((m) => m.includes('"type":"ping"'))).toBe(true)

    // Pong arrives at 150ms (before 180ms timeout)
    await vi.advanceTimersByTimeAsync(50)
    s1.serverSend({ type: 'pong', ts: Date.now() })

    // Advance past original 180ms deadline (to 195ms, just before next heartbeat at 200ms)
    await vi.advanceTimersByTimeAsync(45)
    expect(s1.closeCalls).toHaveLength(0)
    expect(client.connected.value).toBe(true)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('coalesces burst wake events and avoids duplicate pings while tightening pongTimer only when earlier', async () => {
    FakeWebSocket.replyToPing = false
    const { win, doc } = installMockDom('visible')

    const client = makeClient({
      heartbeatIntervalMs: 10_000,
      pongTimeoutMs: 10_000,
      reconnectBaseMs: 500,
    })

    client.connect()
    await vi.advanceTimersByTimeAsync(0)
    const s1 = FakeWebSocket.instances[0]

    // Open socket: back-to-back online + visibilitychange should send only 1 ping and arm 5000ms timer
    win.dispatch('online')
    await vi.advanceTimersByTimeAsync(20)
    doc.dispatch('visibilitychange')

    const pingCountAfterBurst = s1.sent.filter((m) => m.includes('"type":"ping"')).length
    expect(pingCountAfterBurst).toBe(1)

    // After 350ms cooldown expires, another wake event still sees armed pongTimer (due at t+5000)
    // and must NOT send a duplicate ping; existing earlier deadline (t+5000 < t+350+5000) stays intact
    await vi.advanceTimersByTimeAsync(350)
    win.dispatch('online')
    expect(s1.sent.filter((m) => m.includes('"type":"ping"')).length).toBe(1)

    // At 5000ms from first wake, pongTimer fires
    await vi.advanceTimersByTimeAsync(4630)
    expect(s1.closeCalls).toEqual([{ code: 4000, reason: 'Heartbeat pong timeout' }])

    // Now test tightening: when heartbeat arms a 10_000ms timer, a wake event tightens it to 5000ms without extra ping
    FakeWebSocket.instances = []
    await vi.advanceTimersByTimeAsync(500)
    const s2 = FakeWebSocket.instances[0]
    expect(client.connected.value).toBe(true)

    // Trigger 10s heartbeat
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s2.sent.filter((m) => m.includes('"type":"ping"')).length).toBe(1)

    // 1000ms later (remaining 9000ms), wake fires -> tightens to 5000ms, still only 1 ping
    await vi.advanceTimersByTimeAsync(1000)
    win.dispatch('online')
    expect(s2.sent.filter((m) => m.includes('"type":"ping"')).length).toBe(1)

    // 4999ms later: not closed yet; +1ms (5000ms after wake): closed
    await vi.advanceTimersByTimeAsync(4999)
    expect(s2.closeCalls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(s2.closeCalls).toEqual([{ code: 4000, reason: 'Heartbeat pong timeout' }])

    // When disconnected/closed, burst wake events only call connect() once and do not double-reset backoff
    FakeWebSocket.autoOpen = false
    await vi.advanceTimersByTimeAsync(300)
    const beforeBurstCount = FakeWebSocket.instances.length
    win.dispatch('online')
    doc.dispatch('visibilitychange')
    expect(FakeWebSocket.instances.length).toBe(beforeBurstCount + 1)
  })

  it('isolates stale socket onopen and onclose from the active socket', async () => {
    FakeWebSocket.autoOpen = false

    const client = makeClient({
      heartbeatIntervalMs: 1000,
      pongTimeoutMs: 1000,
      reconnectBaseMs: 500,
    })

    client.connect()
    const s1 = FakeWebSocket.instances[0]

    // Disconnect then reconnect before S1 ever opened
    client.disconnect()
    client.connect()
    const s2 = FakeWebSocket.instances[1]

    // Stale S1.onopen must close itself and not mark client connected
    s1.open()
    expect(s1.closeCalls).toHaveLength(1)
    expect(client.connected.value).toBe(false)
    expect(client.connecting.value).toBe(true)

    // Active S2 opens
    s2.open()
    expect(client.connected.value).toBe(true)
    expect(client.connecting.value).toBe(false)

    // Stale S1.onclose must not affect S2
    s1.serverDrop()
    expect(client.connected.value).toBe(true)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('disconnect() unbinds lifecycle listeners, rejects pending RPCs, and ignores hidden visibility', async () => {
    const { win, doc } = installMockDom('hidden')

    const client = makeClient({
      heartbeatIntervalMs: 1000,
      pongTimeoutMs: 1000,
      reconnectBaseMs: 500,
    })

    client.connect()
    await vi.advanceTimersByTimeAsync(0)
    const s1 = FakeWebSocket.instances[0]

    expect(win.listenerCount('online')).toBe(1)
    expect(doc.listenerCount('visibilitychange')).toBe(1)

    // Hidden visibilitychange must not send a probe ping
    doc.dispatch('visibilitychange')
    expect(s1.sent.filter((m) => m.includes('"type":"ping"'))).toHaveLength(0)

    const pendingRpc = expect(client.rpc('test.disconnect')).rejects.toThrow('WebSocket disconnected')
    client.disconnect()
    await pendingRpc

    expect(win.listenerCount('online')).toBe(0)
    expect(doc.listenerCount('visibilitychange')).toBe(0)
    expect(client.connected.value).toBe(false)
    expect(client.connecting.value).toBe(false)
    expect(s1.closeCalls).toHaveLength(1)

    // Ensure no reconnect is scheduled after disconnect()
    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('applies exponential backoff when server drops immediately after onopen and resets only on valid frame', async () => {
    FakeWebSocket.autoOpen = false

    const client = makeClient({
      heartbeatIntervalMs: 10_000,
      pongTimeoutMs: 10_000,
      reconnectBaseMs: 500,
    })

    client.connect()
    expect(FakeWebSocket.instances).toHaveLength(1)

    // Drop #1 after onopen without any valid server frame -> schedules reconnect in 500ms
    FakeWebSocket.instances[0].open()
    FakeWebSocket.instances[0].serverDrop()

    await vi.advanceTimersByTimeAsync(499)
    expect(FakeWebSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(2)

    // Drop #2 after onopen (malformed frame must NOT reset backoff) -> 1000ms
    FakeWebSocket.instances[1].open()
    FakeWebSocket.instances[1].onmessage?.({ data: '{invalid-json' })
    FakeWebSocket.instances[1].serverDrop()

    await vi.advanceTimersByTimeAsync(999)
    expect(FakeWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(3)

    // Drop #3 after onopen -> 2000ms
    FakeWebSocket.instances[2].open()
    FakeWebSocket.instances[2].serverDrop()

    await vi.advanceTimersByTimeAsync(1999)
    expect(FakeWebSocket.instances).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(4)

    // Drop #4 after onopen -> 4000ms
    FakeWebSocket.instances[3].open()
    FakeWebSocket.instances[3].serverDrop()

    await vi.advanceTimersByTimeAsync(3999)
    expect(FakeWebSocket.instances).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(5)

    // Socket #5 receives a valid server frame -> resets backoff to 500ms
    FakeWebSocket.instances[4].open()
    FakeWebSocket.instances[4].serverSend({ type: 'pong', ts: Date.now() })
    FakeWebSocket.instances[4].serverDrop()

    await vi.advanceTimersByTimeAsync(499)
    expect(FakeWebSocket.instances).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(6)
  })

  it('tracks deterministic entrySyncReady and mountingEntries lifecycle across snapshot, async import, and reconnect reset', async () => {
    vi.useRealTimers()
    const client = makeClient({
      heartbeatIntervalMs: 10_000,
      pongTimeoutMs: 10_000,
      reconnectBaseMs: 50,
    })

    expect(client.entrySyncReady.value).toBe(false)
    expect(client.mountingEntries.value).toEqual([])

    client.connect()
    await vi.waitFor(() => {
      expect(FakeWebSocket.instances[0]?.readyState).toBe(FakeWebSocket.OPEN)
    })
    const s1 = FakeWebSocket.instances[0]!
    expect(client.entrySyncReady.value).toBe(false)

    // Snapshot with a valid data: ESM entry marks entrySyncReady=true and tracks mountingEntries synchronously until import resolves
    const pluginCode = encodeURIComponent(
      `export default { __workbenchClientPlugin: true, setup(c) { c.addPage({ path: '/plugins/demo-sse', name: 'demo-sse', title: 'Demo', component: {} }) } }`,
    )
    s1.serverSend({
      type: 'entry:sync',
      action: 'snapshot',
      entries: [
        {
          id: 'demo-sse-1',
          pluginId: 'demo-sse',
          pluginName: 'demo-sse',
          url: `data:text/javascript,${pluginCode}`,
          version: 1,
        },
      ],
    })

    expect(client.entrySyncReady.value).toBe(true)
    expect(client.mountingEntries.value).toEqual(['demo-sse-1'])

    await vi.waitFor(() => {
      expect(client.mountingEntries.value).toEqual([])
      expect(client.pages.value.some((p) => p.path === '/plugins/demo-sse')).toBe(true)
    })

    // Failed import clears mountingEntries and records entryErrors deterministically
    s1.serverSend({
      type: 'entry:sync',
      action: 'add',
      entries: [
        {
          id: 'broken-entry-1',
          pluginId: 'broken-entry',
          pluginName: 'broken-entry',
          url: 'data:text/javascript,export%20default%20123',
          version: 1,
        },
      ],
    })
    expect(client.mountingEntries.value).toEqual(['broken-entry-1'])
    await vi.waitFor(() => {
      expect(client.mountingEntries.value).toEqual([])
      expect(client.entryErrors.value['broken-entry-1']).toContain('defineClientPlugin')
    })

    // Socket disconnect resets entrySyncReady until the reconnected socket delivers a fresh snapshot
    s1.serverDrop()
    expect(client.connected.value).toBe(false)
    expect(client.entrySyncReady.value).toBe(false)

    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2)
      expect(FakeWebSocket.instances[1]?.readyState).toBe(FakeWebSocket.OPEN)
    })
    const s2 = FakeWebSocket.instances[1]!
    expect(client.entrySyncReady.value).toBe(false)

    s2.serverSend({ type: 'entry:sync', action: 'snapshot', entries: [] })
    expect(client.entrySyncReady.value).toBe(true)
    expect(client.mountingEntries.value).toEqual([])
    expect(client.pages.value).toEqual([])
  })
})
