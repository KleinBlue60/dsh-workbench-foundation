import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  PROTOCOL_VERSION,
  createPhysicalSafetyGuard,
  type FramePriority,
  type NodeManifest,
  type StreamDataFrame,
  type SyncEventEnvelope,
  type TransportChannel,
  type TransportSendOptions,
  type WireFrame,
} from '@workbench/protocol'
import { DeviceCapabilityBus, WsServerTransport } from '../src/index.js'

interface RecordedSend {
  frame: WireFrame
  priority?: FramePriority
}

function createControlledTransport(kind = 'mock'): {
  hostSide: TransportChannel & { bufferedAmount: number }
  peerSide: TransportChannel
  hostSent: RecordedSend[]
  peerReceived: WireFrame[]
  setHostSendDelay: (ms: number) => void
  setBufferedBytes: (bytes: number) => void
} {
  const hostFrames = new Set<(f: WireFrame) => void>()
  const peerFrames = new Set<(f: WireFrame) => void>()
  const hostClose = new Set<(r?: string) => void>()
  const peerClose = new Set<(r?: string) => void>()
  const hostSent: RecordedSend[] = []
  const peerReceived: WireFrame[] = []
  let hostDelayMs = 0
  let closed = false

  const hostSide: TransportChannel & { bufferedAmount: number } = {
    kind,
    bufferedAmount: 0,
    async send(frame: WireFrame, opts?: TransportSendOptions) {
      if (closed) throw new Error('transport closed')
      hostSent.push({ frame, priority: opts?.priority })
      if (hostDelayMs > 0 && opts?.priority === 'telemetry') {
        await new Promise((r) => setTimeout(r, hostDelayMs))
      }
      queueMicrotask(() => {
        if (closed) return
        peerReceived.push(frame)
        for (const fn of peerFrames) fn(frame)
      })
    },
    onFrame(fn) {
      hostFrames.add(fn)
      return () => hostFrames.delete(fn)
    },
    onClose(fn) {
      hostClose.add(fn)
      return () => hostClose.delete(fn)
    },
    async close() {
      if (closed) return
      closed = true
      for (const fn of hostClose) fn('closed')
      for (const fn of peerClose) fn('peer-closed')
    },
  }

  const peerSide: TransportChannel = {
    kind,
    async send(frame: WireFrame) {
      if (closed) throw new Error('transport closed')
      queueMicrotask(() => {
        if (closed) return
        for (const fn of hostFrames) fn(frame)
      })
    },
    onFrame(fn) {
      peerFrames.add(fn)
      return () => peerFrames.delete(fn)
    },
    onClose(fn) {
      peerClose.add(fn)
      return () => peerClose.delete(fn)
    },
    async close() {
      await hostSide.close()
    },
  }

  return {
    hostSide,
    peerSide,
    hostSent,
    peerReceived,
    setHostSendDelay(ms: number) {
      hostDelayMs = ms
    },
    setBufferedBytes(bytes: number) {
      hostSide.bufferedAmount = bytes
    },
  }
}

function makeArmManifest(nodeId: string, withPhysical = true): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId,
    name: `Arm ${nodeId}`,
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [
      { id: 'arm.status', kind: 'command', description: 'Status', exposeToAgent: true, sideEffects: 'read' },
      ...(withPhysical
        ? [{ id: 'arm.move_joints', kind: 'command' as const, description: 'Move', sideEffects: 'physical' as const }]
        : []),
      { id: 'arm.telemetry', kind: 'stream', description: '50Hz telemetry' },
    ],
  }
}

describe('@workbench/dsh-gateway Channel 4 Stream Router & Liveness/Watchdog Monitor', () => {
  const buses: DeviceCapabilityBus[] = []

  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(buses.map((b) => b.dispose()))
    buses.length = 0
  })

  it('enforces stream:ctrl targetNodeId + auth + tenant isolation, monotonic seq stale-drop, downsampling, bounded drop-oldest ring buffer, and control vs telemetry priority', async () => {
    let clockMs = 1000
    const bus = new DeviceCapabilityBus({
      policy: {
        rules: [
          { nodeId: 'viewer-a', tenantId: 'alice', allowActions: ['stream:arm.telemetry'] },
          { nodeId: 'viewer-b', tenantId: 'bob', allowActions: ['stream:arm.telemetry'] },
          { nodeId: 'unauth-a', tenantId: 'alice', allowActions: [] },
        ],
      },
      streamBackpressure: {
        maxBufferedFrames: 8,
        wsHighWaterBytes: 65_536,
        now: () => clockMs,
        highWaterRetryMs: 5,
      },
    })
    buses.push(bus)

    const prodA = createControlledTransport()
    const viewerA = createControlledTransport()
    const unauthA = createControlledTransport()
    const viewerB = createControlledTransport()

    const attProd = bus.attachTransport(prodA.hostSide, { expectedTrustTier: 'remote-node', tenantId: 'alice' })
    const attViewA = bus.attachTransport(viewerA.hostSide, { expectedTrustTier: 'remote-node', tenantId: 'alice' })
    const attUnauth = bus.attachTransport(unauthA.hostSide, { expectedTrustTier: 'remote-node', tenantId: 'alice' })
    const attViewB = bus.attachTransport(viewerB.hostSide, { expectedTrustTier: 'remote-node', tenantId: 'bob' })

    await prodA.peerSide.send({ type: 'hello', manifest: makeArmManifest('arm-a', false) })
    await viewerA.peerSide.send({ type: 'hello', manifest: makeArmManifest('viewer-a', false) })
    await unauthA.peerSide.send({ type: 'hello', manifest: makeArmManifest('unauth-a', false) })
    await viewerB.peerSide.send({ type: 'hello', manifest: makeArmManifest('viewer-b', false) })
    await Promise.all([attProd, attViewA, attUnauth, attViewB])

    // 1. stream:ctrl without targetNodeId, unauthorized, or cross-tenant MUST NOT be forwarded
    await viewerA.peerSide.send({ type: 'stream:ctrl', channelId: 'ch', streamId: 'arm.telemetry', action: 'open' })
    await unauthA.peerSide.send({ type: 'stream:ctrl', channelId: 'ch', streamId: 'arm.telemetry', action: 'open', targetNodeId: 'arm-a' })
    await viewerB.peerSide.send({ type: 'stream:ctrl', channelId: 'ch', streamId: 'arm.telemetry', action: 'open', targetNodeId: 'arm-a' })
    await new Promise((r) => setTimeout(r, 20))
    expect(prodA.hostSent.filter((s) => s.frame.type === 'stream:ctrl')).toHaveLength(0)

    // 2. Authorized same-tenant open forwards with Priority-0 'control'
    await viewerA.peerSide.send({
      type: 'stream:ctrl',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      action: 'open',
      targetNodeId: 'arm-a',
    })
    await new Promise((r) => setTimeout(r, 20))
    const ctrlSent = prodA.hostSent.filter((s) => s.frame.type === 'stream:ctrl')
    expect(ctrlSent).toHaveLength(1)
    expect(ctrlSent[0]!.priority).toBe('control')

    // 3. Monotonic seq stale-drop + bounded drop-oldest ring buffer (maxBufferedFrames=8) under high-water stall
    const localFrames: StreamDataFrame[] = []
    bus.onStream((f) => localFrames.push(f), { tenantId: 'alice' })

    // Stall subscriber socket above wsHighWaterBytes (65_536)
    viewerA.setBufferedBytes(128_000)

    for (let seq = 1; seq <= 20; seq += 1) {
      await prodA.peerSide.send({
        type: 'stream:data',
        channelId: 'ch',
        streamId: 'arm.telemetry',
        seq,
        encoding: 'json',
        payload: { seq },
      })
    }
    // Stale/duplicate seq <= 20 MUST be dropped
    await prodA.peerSide.send({
      type: 'stream:data',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      seq: 15,
      encoding: 'json',
      payload: { seq: 15, stale: true },
    })
    await prodA.peerSide.send({
      type: 'stream:data',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      seq: 20,
      encoding: 'json',
      payload: { seq: 20, dup: true },
    })
    await new Promise((r) => setTimeout(r, 25))

    expect(localFrames).toHaveLength(20)
    const metricsBeforeDrain = bus.getStreamMetrics()
    expect(metricsBeforeDrain.staleDroppedFrames).toBe(2)
    expect(metricsBeforeDrain.droppedFrames).toBeGreaterThanOrEqual(12)
    expect(metricsBeforeDrain.highWaterDrops).toBeGreaterThanOrEqual(1)

    // Clear high-water pressure -> only newest <= 8 frames drain with priority='telemetry'
    viewerA.setBufferedBytes(0)
    await new Promise((r) => setTimeout(r, 35))

    const telemetrySent = viewerA.hostSent.filter((s) => s.frame.type === 'stream:data')
    expect(telemetrySent.length).toBeLessThanOrEqual(8)
    expect(telemetrySent.every((s) => s.priority === 'telemetry')).toBe(true)
    const receivedSeqs = telemetrySent.map((s) => (s.frame as StreamDataFrame).seq)
    expect(receivedSeqs[receivedSeqs.length - 1]).toBe(20)
    expect(receivedSeqs[0]).toBeGreaterThanOrEqual(13)

    // 4. Downsampling via maxHz=10 (min interval 100ms) + pause/resume
    await viewerA.peerSide.send({
      type: 'stream:ctrl',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      action: 'open',
      targetNodeId: 'arm-a',
      maxHz: 10,
    })
    await new Promise((r) => setTimeout(r, 15))
    const beforeDownsample = viewerA.hostSent.filter((s) => s.frame.type === 'stream:data').length

    clockMs = 5000
    for (let i = 0; i < 5; i += 1) {
      await prodA.peerSide.send({
        type: 'stream:data',
        channelId: 'ch',
        streamId: 'arm.telemetry',
        seq: 21 + i,
        encoding: 'json',
        payload: { i },
      })
      await new Promise((r) => setTimeout(r, 5))
      clockMs += 20 // 50Hz producer vs 10Hz subscriber cap
    }
    await new Promise((r) => setTimeout(r, 20))
    const afterDownsample = viewerA.hostSent.filter((s) => s.frame.type === 'stream:data').length
    expect(afterDownsample - beforeDownsample).toBe(1)
    expect(bus.getStreamMetrics().downsampledFrames).toBeGreaterThanOrEqual(4)

    // Pause blocks forwarding; close removes subscription
    await viewerA.peerSide.send({
      type: 'stream:ctrl',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      action: 'pause',
      targetNodeId: 'arm-a',
    })
    await new Promise((r) => setTimeout(r, 15))
    clockMs += 500
    await prodA.peerSide.send({
      type: 'stream:data',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      seq: 30,
      encoding: 'json',
      payload: { paused: true },
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(viewerA.hostSent.filter((s) => s.frame.type === 'stream:data').length).toBe(afterDownsample)

    await viewerA.peerSide.send({
      type: 'stream:ctrl',
      channelId: 'ch',
      streamId: 'arm.telemetry',
      action: 'close',
      targetNodeId: 'arm-a',
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(bus.getStreamMetrics().activeSubscriptions).toBe(0)
  })

  it('probes physical nodes at watchdogTimeoutMs/3, trips <=500ms watchdog -> latches E-Stop + broadcasts alert + evicts dead node, and probes/evicts normal nodes at 10s/25s', async () => {
    let clockMs = 100_000
    const safety = createPhysicalSafetyGuard({ now: () => clockMs })
    const tripped: string[] = []
    const evicted: string[] = []

    const bus = new DeviceCapabilityBus({
      physicalSafety: safety,
      liveness: {
        enabled: false,
        now: () => clockMs,
        physicalWatchdogTimeoutMs: 450,
        normalPingIntervalMs: 10_000,
        normalEvictTimeoutMs: 25_000,
        onWatchdogTrip: (ev) => tripped.push(`${ev.tenantId}:${ev.nodeId}:${ev.timeoutMs}`),
        onEvict: (ev) => evicted.push(`${ev.tenantId}:${ev.nodeId}`),
      },
    })
    buses.push(bus)

    const events: SyncEventEnvelope[] = []
    bus.onEvent((e) => events.push(e), { tenantId: 'default' })

    const armConn = createControlledTransport()
    const sensorConn = createControlledTransport()

    const attArm = bus.attachTransport(armConn.hostSide, { expectedTrustTier: 'remote-node' })
    const attSensor = bus.attachTransport(sensorConn.hostSide, { expectedTrustTier: 'remote-node' })
    await armConn.peerSide.send({ type: 'hello', manifest: makeArmManifest('arm-1', true) })
    await sensorConn.peerSide.send({ type: 'hello', manifest: makeArmManifest('sensor-1', false) })
    await Promise.all([attArm, attSensor])

    const monitor = bus.getLivenessMonitor()

    // At +150ms (450 / 3): physical node receives ping probe (priority='control'); normal node does NOT
    clockMs += 150
    monitor.tick()
    expect(armConn.hostSent.filter((s) => s.frame.type === 'ping')).toHaveLength(1)
    expect(armConn.hostSent.find((s) => s.frame.type === 'ping')?.priority).toBe('control')
    expect(sensorConn.hostSent.filter((s) => s.frame.type === 'ping')).toHaveLength(0)

    // Pong from arm resets silence timer
    await armConn.peerSide.send({ type: 'pong', ts: clockMs })
    await new Promise((r) => setTimeout(r, 15))
    clockMs += 350 // only 350ms since pong (< 450ms)
    monitor.tick()
    expect(safety.isEstopLatched({ tenantId: 'default', nodeId: 'arm-1' })).toBe(false)
    expect(tripped).toHaveLength(0)

    // Now silence exceeds 450ms (<= 500ms) -> watchdog trips, latches E-Stop, publishes alert, evicts arm-1!
    clockMs += 110 // 460ms since last pong
    monitor.tick()
    await new Promise((r) => setTimeout(r, 20))

    expect(tripped).toEqual(['default:arm-1:450'])
    expect(safety.isEstopLatched({ tenantId: 'default', nodeId: 'arm-1' })).toBe(true)
    expect(bus.getNodeManifest('arm-1')).toBeUndefined()
    expect(events.some((e) => e.topic === 'safety.watchdog_trip' && (e.payload as { nodeId?: string })?.nodeId === 'arm-1')).toBe(true)
    // Connected same-tenant peer receives event:pub alert
    expect(
      sensorConn.hostSent.some(
        (s) => s.frame.type === 'event:pub' && s.frame.envelope.topic === 'safety.watchdog_trip' && s.priority === 'control',
      ),
    ).toBe(true)

    // Normal node: probed at 10s, evicted at 25s
    clockMs += 10_000
    monitor.tick()
    expect(sensorConn.hostSent.filter((s) => s.frame.type === 'ping').length).toBeGreaterThanOrEqual(1)
    expect(bus.getNodeManifest('sensor-1')).toBeDefined()

    clockMs += 15_500
    monitor.tick()
    expect(evicted).toEqual(['default:sensor-1'])
    expect(bus.getNodeManifest('sensor-1')).toBeUndefined()
  })

  it('triggers real WsServerTransport telemetry backpressure from ws.bufferedAmount and bounds/prunes lastSeqByStream', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', () => resolve())
      wss.once('error', reject)
    })
    const addr = wss.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const serverSocketReady = new Promise<WebSocket>((resolve) => {
      wss.once('connection', (ws) => resolve(ws))
    })

    const clientWs = new WebSocket(`ws://127.0.0.1:${port}`)
    const [serverWs] = await Promise.all([
      serverSocketReady,
      new Promise<void>((resolve, reject) => {
        clientWs.once('open', () => resolve())
        clientWs.once('error', reject)
      }),
    ])

    const bus = new DeviceCapabilityBus({
      policy: {
        rules: [{ nodeId: 'ws-viewer', allowActions: ['stream:arm.telemetry'] }],
      },
      streamBackpressure: {
        maxBufferedFrames: 4,
        wsHighWaterBytes: 1024,
        highWaterRetryMs: 5,
        maxTrackedStreams: 3,
      },
    })
    buses.push(bus)

    try {
      const serverTransport = new WsServerTransport(serverWs)
      expect(serverTransport.bufferedAmount).toBe(serverWs.bufferedAmount)
      expect(serverTransport.getBufferedBytes()).toBe(serverWs.bufferedAmount)

      const prod = createControlledTransport()
      const attProd = bus.attachTransport(prod.hostSide, { expectedTrustTier: 'remote-node' })
      const attViewer = bus.attachTransport(serverTransport, { expectedTrustTier: 'remote-node' })

      const receivedFrames: WireFrame[] = []
      clientWs.on('message', (data) => {
        receivedFrames.push(JSON.parse(data.toString('utf8')) as WireFrame)
      })

      await prod.peerSide.send({ type: 'hello', manifest: makeArmManifest('arm-real-ws', false) })
      clientWs.send(JSON.stringify({ type: 'hello', manifest: makeArmManifest('ws-viewer', false) }))
      await Promise.all([attProd, attViewer])

      // Open stream subscription from real WS client
      clientWs.send(
        JSON.stringify({
          type: 'stream:ctrl',
          channelId: 'ch-ws',
          streamId: 'arm.telemetry',
          action: 'open',
          targetNodeId: 'arm-real-ws',
        }),
      )
      await new Promise((r) => setTimeout(r, 30))

      // Pause client TCP reads and cork server TCP writes so real ws.bufferedAmount
      // deterministically exceeds 1024 across both Windows and large-buffer Linux loopbacks
      const clientNetSocket = (clientWs as unknown as { _socket?: { pause?: () => void; resume?: () => void } })._socket
      const serverNetSocket = (serverWs as unknown as { _socket?: { cork?: () => void; uncork?: () => void } })._socket
      clientNetSocket?.pause?.()
      serverNetSocket?.cork?.()

      const bigChunk = 'X'.repeat(64 * 1024)
      for (let i = 0; i < 64 && serverWs.bufferedAmount <= 1024; i += 1) {
        serverWs.send(JSON.stringify({ type: 'pong', ts: i, pad: bigChunk }))
      }
      expect(serverWs.bufferedAmount).toBeGreaterThan(1024)
      expect(serverTransport.bufferedAmount).toBe(serverWs.bufferedAmount)
      expect(serverTransport.getBufferedBytes()).toBe(serverWs.bufferedAmount)

      // Send telemetry frames while real socket is above high-water threshold
      for (let seq = 1; seq <= 12; seq += 1) {
        await prod.peerSide.send({
          type: 'stream:data',
          channelId: 'ch-ws',
          streamId: 'arm.telemetry',
          seq,
          encoding: 'json',
          payload: { seq },
        })
      }
      await new Promise((r) => setTimeout(r, 30))

      const metricsUnderPressure = bus.getStreamMetrics()
      expect(metricsUnderPressure.highWaterDrops).toBeGreaterThanOrEqual(1)
      expect(metricsUnderPressure.droppedFrames).toBeGreaterThanOrEqual(8)

      // Uncork server writes and resume client reads -> newest buffered frames drain over real WS
      serverNetSocket?.uncork?.()
      clientNetSocket?.resume?.()
      const deadline = Date.now() + 3000
      while (
        Date.now() < deadline &&
        !receivedFrames.some((f) => f.type === 'stream:data' && f.seq === 12)
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      const streamReceived = receivedFrames.filter((f): f is StreamDataFrame => f.type === 'stream:data')
      expect(streamReceived.length).toBeGreaterThanOrEqual(1)
      expect(streamReceived.length).toBeLessThanOrEqual(4)
      expect(streamReceived[streamReceived.length - 1]?.seq).toBe(12)

      // Verify maxTrackedStreams=3 caps lastSeqByStream via LRU eviction
      const seenLocal: Array<{ ch: string; seq: number }> = []
      bus.onStream((f) => seenLocal.push({ ch: f.channelId, seq: f.seq }))
      for (const ch of ['dyn-1', 'dyn-2', 'dyn-3', 'dyn-4']) {
        await prod.peerSide.send({
          type: 'stream:data',
          channelId: ch,
          streamId: 'arm.telemetry',
          seq: 10,
          encoding: 'json',
          payload: {},
        })
      }
      await new Promise((r) => setTimeout(r, 20))
      // dyn-1 was evicted when dyn-4 arrived -> seq 5 on dyn-1 is accepted again (not stale-dropped)
      await prod.peerSide.send({
        type: 'stream:data',
        channelId: 'dyn-1',
        streamId: 'arm.telemetry',
        seq: 5,
        encoding: 'json',
        payload: {},
      })
      // dyn-4 is still tracked -> seq 5 on dyn-4 IS stale-dropped
      await prod.peerSide.send({
        type: 'stream:data',
        channelId: 'dyn-4',
        streamId: 'arm.telemetry',
        seq: 5,
        encoding: 'json',
        payload: {},
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(seenLocal.some((x) => x.ch === 'dyn-1' && x.seq === 5)).toBe(true)
      expect(seenLocal.some((x) => x.ch === 'dyn-4' && x.seq === 5)).toBe(false)
    } finally {
      clientWs.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })
})
