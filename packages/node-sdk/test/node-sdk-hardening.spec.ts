import { createServer } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import {
  DeviceNode,
  StdioTransport,
  WORKBENCH_WS_SUBPROTOCOL,
  WsClientTransport,
} from '../src/index.js'

const SAMPLE_MANIFEST: NodeManifest = {
  protocolVersion: PROTOCOL_VERSION,
  nodeId: 'sdk-hardening-node',
  name: 'SDK Hardening Node',
  version: '0.2.0',
  trustTier: 'isolated-proc',
  provides: [
    { id: 'math.add', kind: 'command', description: 'Add numbers', exposeToAgent: true },
  ],
}

describe('@workbench/node-sdk R0-A2 hardening', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => {})
    }
  })

  it('frames large multi-chunk NDJSON lines in O(M) and recovers cleanly after oversized lines', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const errOut = new PassThrough()

    const transport = new StdioTransport({
      input,
      output,
      errorOutput: errOut,
      maxLineBytes: 4096,
    })

    const received: WireFrame[] = []
    transport.onFrame((f) => received.push(f))

    // 1. Oversized line split across chunks is dropped without corrupting the next line
    input.write('{"type":"rpc:req","id":"big","method":"a.b","params":"' + 'x'.repeat(3000))
    input.write('y'.repeat(3000) + '"}\n')

    // 2. Valid frame split into tiny chunks (including multi-byte UTF-8) + second frame in same final chunk
    const frame1 = JSON.stringify({
      type: 'rpc:req',
      id: 'ok-1',
      method: 'math.add',
      params: { text: '你好世界-'.repeat(40) },
    })
    const frame2 = JSON.stringify({ type: 'ping', ts: 42 })
    const combined = Buffer.from(`${frame1}\n${frame2}\n`, 'utf8')
    for (let i = 0; i < combined.length; i += 17) {
      input.write(combined.subarray(i, i + 17))
    }

    await new Promise((r) => setTimeout(r, 25))
    expect(received).toHaveLength(2)
    expect(received[0]).toMatchObject({ type: 'rpc:req', id: 'ok-1' })
    expect(received[1]).toEqual({ type: 'ping', ts: 42 })

    await transport.close()
  })

  it('offers [workbench.v2, wb-token.<secret>] subprotocols and fails closed on malformed WS frames', async () => {
    const offeredHeaders: string[] = []
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: (protocols) =>
        protocols.has(WORKBENCH_WS_SUBPROTOCOL) ? WORKBENCH_WS_SUBPROTOCOL : false,
    })
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    })

    await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
    const addr = wss.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    wss.on('connection', (ws, req) => {
      offeredHeaders.push(String(req.headers['sec-websocket-protocol'] ?? ''))
      // Immediately send malformed JSON on second connection, invalid WireFrame on third
      if (offeredHeaders.length === 2) {
        ws.send('{not-json')
      } else if (offeredHeaders.length === 3) {
        ws.send(JSON.stringify({ type: 'unknown:frame' }))
      }
    })

    // 1. Subprotocol auth succeeds when server echoes ONLY 'workbench.v2'
    const c1 = new WsClientTransport({
      url: `ws://127.0.0.1:${port}/ws`,
      authToken: 'top-secret-token',
      useSubprotocolAuth: true,
    })
    await c1.open()
    expect(offeredHeaders[0]!.split(',').map((s) => s.trim())).toEqual([
      'workbench.v2',
      'wb-token.top-secret-token',
    ])
    expect(c1.negotiatedProtocol).toBe('workbench.v2')
    await c1.close()

    // 2. Malformed JSON from server triggers fail-closed disconnect
    const c2 = new WsClientTransport({
      url: `ws://127.0.0.1:${port}/ws`,
      authToken: 'top-secret-token',
      useSubprotocolAuth: true,
    })
    const c2Closed = new Promise<string>((resolve) => c2.onClose((r) => resolve(r ?? '')))
    await c2.open()
    expect(await c2Closed).toContain('INVALID_JSON')

    // 3. Invalid WireFrame from server triggers fail-closed disconnect
    const c3 = new WsClientTransport({
      url: `ws://127.0.0.1:${port}/ws`,
      authToken: 'top-secret-token',
      useSubprotocolAuth: true,
    })
    const c3Closed = new Promise<string>((resolve) => c3.onClose((r) => resolve(r ?? '')))
    await c3.open()
    expect(await c3Closed).toContain('INVALID_FRAME')
  })

  it('bounds WsClientTransport.close() timeout when remote server ignores close frames', async () => {
    const rawSockets: Array<{ destroy: () => void }> = []
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    cleanups.push(async () => {
      for (const s of rawSockets) s.destroy()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    })
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
    const addr = wss.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    // Pause raw TCP server socket right after upgrade so WS close handshake never completes
    const rawServer = createServer()
    cleanups.push(async () => {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()))
    })

    wss.on('connection', (ws) => {
      const sock = (ws as unknown as { _socket?: { pause: () => void; destroy: () => void } })._socket
      if (sock) {
        rawSockets.push(sock)
        sock.pause()
      }
    })

    const client = new WsClientTransport({
      url: `ws://127.0.0.1:${port}/ws`,
      closeTimeoutMs: 120,
    })
    await client.open()

    const start = Date.now()
    await client.close()
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(1000)
  })

  it('clears timers and prevents UnhandledPromiseRejection when transport.send() fails in DeviceNode', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    cleanups.push(async () => {
      process.off('unhandledRejection', onUnhandled)
    })

    const frameHandlers = new Set<(frame: WireFrame) => void>()
    const closeHandlers = new Set<(reason?: string) => void>()
    let failNextSend = false

    const flakyTransport: TransportChannel = {
      kind: 'flaky',
      async send(frame) {
        if (failNextSend) {
          throw new Error('SOCKET_WRITE_FAILED')
        }
        if (frame.type === 'hello') {
          queueMicrotask(() => {
            for (const h of frameHandlers) {
              h({ type: 'hello:ack', ok: true, protocolVersion: PROTOCOL_VERSION })
            }
          })
        }
      },
      onFrame(h) {
        frameHandlers.add(h)
        return () => frameHandlers.delete(h)
      },
      onClose(h) {
        closeHandlers.add(h)
        return () => closeHandlers.delete(h)
      },
      async close() {
        for (const h of closeHandlers) h('closed')
      },
    }

    const node = new DeviceNode({ manifest: SAMPLE_MANIFEST, handshakeTimeoutMs: 50 })
    node.handleCommand('math.add', () => ({ sum: 3 }))
    const disconnect = await node.connect(flakyTransport)

    // 1. Failing send() in invoke() cleans up timer & pendingRpcs without UnhandledPromiseRejection
    failNextSend = true
    await expect(node.invoke('other-node', 'other.cmd', {}, 40)).rejects.toThrow(/SOCKET_WRITE_FAILED/)

    // 2. Failing send() inside async handleIncomingFrame() does not cause UnhandledPromiseRejection
    for (const h of frameHandlers) {
      h({ type: 'rpc:req', id: 'incoming-1', method: 'math.add', params: {} })
    }

    await new Promise((r) => setTimeout(r, 80))
    expect(unhandled).toEqual([])

    await disconnect()
  })
})
