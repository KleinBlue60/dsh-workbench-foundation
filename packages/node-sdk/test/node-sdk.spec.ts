import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import { DeviceNode, StdioTransport, WsClientTransport } from '../src/index.js'

function createLinkedChannels(): [TransportChannel, TransportChannel] {
  const aFrames = new Set<(frame: WireFrame) => void>()
  const bFrames = new Set<(frame: WireFrame) => void>()
  const aClose = new Set<(reason?: string) => void>()
  const bClose = new Set<(reason?: string) => void>()

  const a: TransportChannel = {
    kind: 'mock',
    async send(frame) {
      queueMicrotask(() => {
        for (const fn of bFrames) fn(frame)
      })
    },
    onFrame(fn) {
      aFrames.add(fn)
      return () => aFrames.delete(fn)
    },
    onClose(fn) {
      aClose.add(fn)
      return () => aClose.delete(fn)
    },
    async close() {
      for (const fn of aClose) fn('closed')
      for (const fn of bClose) fn('peer-closed')
    },
  }

  const b: TransportChannel = {
    kind: 'mock',
    async send(frame) {
      queueMicrotask(() => {
        for (const fn of aFrames) fn(frame)
      })
    },
    onFrame(fn) {
      bFrames.add(fn)
      return () => bFrames.delete(fn)
    },
    onClose(fn) {
      bClose.add(fn)
      return () => bClose.delete(fn)
    },
    async close() {
      for (const fn of bClose) fn('closed')
      for (const fn of aClose) fn('peer-closed')
    },
  }

  return [a, b]
}

const SAMPLE_MANIFEST: NodeManifest = {
  protocolVersion: PROTOCOL_VERSION,
  nodeId: 'test-node',
  name: 'Test Node',
  version: '0.2.0',
  trustTier: 'isolated-proc',
  provides: [
    { id: 'math.add', kind: 'command', description: 'Add two numbers', exposeToAgent: true },
    { id: 'node.status', kind: 'state', description: 'Status' },
    { id: 'node.events', kind: 'event', description: 'Events' },
    { id: 'node.stream', kind: 'stream', description: 'Stream' },
  ],
}

describe('@workbench/node-sdk', () => {
  it('completes handshake, handles RPC, and emits state/event/stream frames via DeviceNode', async () => {
    const [clientCh, hostCh] = createLinkedChannels()
    const received: WireFrame[] = []

    hostCh.onFrame(async (frame) => {
      received.push(frame)
      if (frame.type === 'hello') {
        await hostCh.send({
          type: 'hello:ack',
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          grantedCapabilities: ['math.add'],
        })
      }
    })

    const node = new DeviceNode({ manifest: SAMPLE_MANIFEST })
    node.handleCommand('math.add', (params) => {
      const p = params as { a: number; b: number }
      return { sum: p.a + p.b }
    })

    const disconnect = await node.connect(clientCh)
    expect(await node.publishState('node.status', { ok: true })).toBe(1)
    expect(await node.publishState('node.status', { ok: true, count: 2 })).toBe(2)
    expect(await node.publishEvent('ch1', 'node.events', { hello: 'world' }, 'idem-1')).toBe(1)
    expect(await node.sendStream('ch1', 'node.stream', { val: 42 })).toBe(1)

    const rpcPromise = new Promise<WireFrame>((resolve) => {
      const off = hostCh.onFrame((f) => {
        if (f.type === 'rpc:res' && f.id === 'req-1') {
          off()
          resolve(f)
        }
      })
    })
    await hostCh.send({ type: 'rpc:req', id: 'req-1', method: 'math.add', params: { a: 2, b: 3 } })
    const rpcRes = await rpcPromise
    expect(rpcRes).toMatchObject({ type: 'rpc:res', id: 'req-1', ok: true, data: { sum: 5 } })

    expect(received.some((f) => f.type === 'state:snapshot')).toBe(true)
    expect(received.some((f) => f.type === 'state:patch')).toBe(true)
    expect(received.some((f) => f.type === 'event:pub')).toBe(true)
    expect(received.some((f) => f.type === 'stream:data')).toBe(true)

    await disconnect()
  })

  it('safely frames NDJSON over StdioTransport and ignores malformed lines without crashing', async () => {
    const aToB = new PassThrough()
    const bToA = new PassThrough()
    const errOut = new PassThrough()

    const tA = new StdioTransport({ input: bToA, output: aToB, errorOutput: errOut })
    const tB = new StdioTransport({ input: aToB, output: bToA, errorOutput: errOut })

    const got: WireFrame[] = []
    tB.onFrame((f) => got.push(f))

    // Inject malformed line + invalid frame before valid ping
    aToB.write('not-valid-json\n')
    aToB.write('{"type":"unknown:bad"}\n')
    await tA.send({ type: 'ping', ts: 12345 })

    await new Promise((r) => setTimeout(r, 30))
    expect(got).toEqual([{ type: 'ping', ts: 12345 }])

    await tA.close()
    await tB.close()
  })

  it('forbids token in WS URL query string (case-insensitive) and exposes null-safe bufferedAmount/getBufferedBytes', () => {
    expect(
      () => new WsClientTransport({ url: 'ws://127.0.0.1:9999/ws?token=leak' }),
    ).toThrow(/TOKEN_IN_QUERY_FORBIDDEN/)
    expect(
      () => new WsClientTransport({ url: 'ws://127.0.0.1:9999/ws?Token=leak' }),
    ).toThrow(/TOKEN_IN_QUERY_FORBIDDEN/)

    const client = new WsClientTransport({ url: 'ws://127.0.0.1:9999/ws' })
    expect(client.bufferedAmount).toBe(0)
    expect(client.getBufferedBytes()).toBe(0)
  })
})
