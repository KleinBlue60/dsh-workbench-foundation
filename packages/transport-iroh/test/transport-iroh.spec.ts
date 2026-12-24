import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type NodeManifest, type WireFrame } from '@workbench/protocol'
import {
  IrohClientTransport,
  IrohServerEndpoint,
  decodeIrohTicket,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from '../src/index.js'

function makeRemoteManifest(nodeId: string): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId,
    name: `Iroh Node ${nodeId}`,
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [
      { id: 'iroh.echo', kind: 'command', description: 'Echo over iroh QUIC', exposeToAgent: true },
      { id: 'iroh.status', kind: 'state', description: 'Status state' },
      { id: 'iroh.stream', kind: 'stream', description: 'Telemetry stream' },
    ],
  }
}

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 5000,
  label = 'condition',
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

describe('@workbench/transport-iroh native Rust QUIC E2E', () => {
  const servers: IrohServerEndpoint[] = []
  const clients: IrohClientTransport[] = []

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()))
    await Promise.all(servers.map((s) => s.stop()))
    clients.length = 0
    servers.length = 0
  })

  it('enforces fail-closed EndpointId allowlist, completes RPC/state/stream frames, and supports live peer revocation', async () => {
    const server = new IrohServerEndpoint({ relayMode: 'disabled' })
    servers.push(server)
    await server.start()

    const parsed = decodeIrohTicket(server.ticket)
    expect(parsed.endpointId).toBe(server.endpointId)
    expect(parsed.alpn).toBe('workbench/v2')

    const connectedChannels: Array<{
      remoteEndpointId: string
      frames: WireFrame[]
      closed: boolean
    }> = []
    server.onChannel((ch) => {
      const rec = { remoteEndpointId: ch.remoteEndpointId, frames: [] as WireFrame[], closed: false }
      connectedChannels.push(rec)
      ch.onFrame((frame) => {
        rec.frames.push(frame)
        if (frame.type === 'hello') {
          void ch.send({
            type: 'hello:ack',
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            grantedCapabilities: ['iroh.echo'],
          })
        } else if (frame.type === 'rpc:req') {
          void ch.send({
            type: 'rpc:res',
            id: frame.id,
            ok: true,
            data: { echoed: frame.params },
          })
        }
      })
      ch.onClose(() => {
        rec.closed = true
      })
    })

    // 1. Unlisted peer is rejected fail-closed at the QUIC layer
    const deniedKey = loadOrCreateSecretKeyHex()
    const deniedClient = new IrohClientTransport({
      ticket: server.ticket,
      secretKeyHex: deniedKey,
      relayMode: 'disabled',
    })
    clients.push(deniedClient)

    const deniedClosed = new Promise<string>((resolve) => {
      deniedClient.onClose((reason) => resolve(reason ?? 'closed'))
    })
    let openError = ''
    await deniedClient.open().catch((err) => {
      openError = err instanceof Error ? err.message : String(err)
    })
    const deniedReason =
      openError ||
      (await Promise.race([
        deniedClosed,
        new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]))
    expect(deniedReason).not.toBe('timeout')
    expect(deniedReason).toContain('PEER_NOT_ALLOWED')
    expect(connectedChannels).toHaveLength(0)

    // 2. Explicitly allow client EndpointId -> full handshake + RPC + state + stream works
    const allowedClientId = deniedClient.localEndpointId
    await deniedClient.close()
    expect(allowedClientId).toBe(deriveEndpointIdFromSecretKeyHex(deniedKey))

    await server.allowPeer(allowedClientId)
    expect(await server.listAllowedPeers()).toEqual([allowedClientId])

    const client = new IrohClientTransport({
      ticket: server.ticket,
      secretKeyHex: deniedKey,
      relayMode: 'disabled',
    })
    clients.push(client)

    const clientFrames: WireFrame[] = []
    client.onFrame((f) => clientFrames.push(f))
    let clientClosedReason = ''
    client.onClose((reason) => {
      clientClosedReason = reason ?? 'closed'
    })

    await client.open()
    expect(client.remoteEndpointId).toBe(server.endpointId)

    await client.send({ type: 'hello', manifest: makeRemoteManifest('iroh-node-1') })
    await waitFor(
      () => clientFrames.find((f) => f.type === 'hello:ack' && f.ok),
      5000,
      'hello:ack',
    )

    await client.send({
      type: 'rpc:req',
      id: 'iroh-rpc-1',
      targetNodeId: 'host',
      method: 'iroh.echo',
      params: { msg: 'quic-ok' },
    })
    const rpcRes = await waitFor(
      () => clientFrames.find((f) => f.type === 'rpc:res' && f.id === 'iroh-rpc-1'),
      5000,
      'rpc:res',
    )
    expect(rpcRes).toMatchObject({ ok: true, data: { echoed: { msg: 'quic-ok' } } })

    await client.send({
      type: 'state:snapshot',
      nodeId: 'iroh-node-1',
      key: 'iroh.status',
      version: 1,
      data: { online: true },
    })
    await client.send({
      type: 'stream:data',
      channelId: 'ch-1',
      streamId: 'iroh.stream',
      seq: 1,
      encoding: 'json',
      payload: { sample: 42 },
    })
    await waitFor(
      () => connectedChannels[0]?.frames.some((f) => f.type === 'stream:data'),
      5000,
      'stream:data',
    )

    // 3. Live revocation disconnects active peer immediately and preserves PEER_REVOKED close reason
    await server.revokePeer(allowedClientId)
    await waitFor(() => connectedChannels[0]?.closed === true, 5000, 'server channel close')
    await waitFor(() => clientClosedReason.length > 0, 5000, 'client close on revoke')
    expect(clientClosedReason).toContain('PEER_REVOKED')
  })

  it('rejects malformed JSON and invalid WireFrame immediately (zero-tolerance) and enforces maxFrameBytes', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowAnyPeer: true,
      maxFrameBytes: 1024,
    })
    servers.push(server)
    await server.start()

    server.onChannel((ch) => {
      ch.onFrame((f) => {
        if (f.type === 'hello') {
          void ch.send({
            type: 'hello:ack',
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
          })
        }
      })
    })

    // 1. Pre-handshake malformed JSON -> receives hello:ack(INVALID_JSON) then closes with INVALID_JSON reason
    const c1 = new IrohClientTransport({ ticket: server.ticket, relayMode: 'disabled' })
    clients.push(c1)
    const c1Frames: WireFrame[] = []
    let c1CloseReason = ''
    c1.onFrame((f) => c1Frames.push(f))
    c1.onClose((reason) => {
      c1CloseReason = reason ?? ''
    })
    await c1.open()
    await c1.sendRaw('{broken-json')
    const ackErr1 = await waitFor(
      () => c1Frames.find((f) => f.type === 'hello:ack'),
      5000,
      'hello:ack INVALID_JSON',
    )
    expect(ackErr1).toMatchObject({ ok: false, error: { code: 'INVALID_JSON' } })
    await waitFor(() => c1CloseReason.length > 0, 5000, 'c1 closed after invalid JSON')
    expect(c1CloseReason).toContain('INVALID_JSON')

    // 2. Post-handshake invalid WireFrame -> immediate close preserving INVALID_FRAME reason
    const c2 = new IrohClientTransport({ ticket: server.ticket, relayMode: 'disabled' })
    clients.push(c2)
    const c2Frames: WireFrame[] = []
    let c2CloseReason = ''
    c2.onFrame((f) => c2Frames.push(f))
    c2.onClose((reason) => {
      c2CloseReason = reason ?? ''
    })
    await c2.open()
    await c2.send({ type: 'hello', manifest: makeRemoteManifest('iroh-bad-frame') })
    await waitFor(() => c2Frames.find((f) => f.type === 'hello:ack' && f.ok), 5000, 'c2 hello:ack')
    await c2.sendRaw(JSON.stringify({ type: 'unknown:frame' }))
    await waitFor(() => c2CloseReason.length > 0, 5000, 'c2 closed after invalid frame')
    expect(c2CloseReason).toContain('INVALID_FRAME')

    // 3. Oversized frame rejected fail-closed preserving maxFrameBytes reason
    const c3 = new IrohClientTransport({
      ticket: server.ticket,
      relayMode: 'disabled',
      maxFrameBytes: 4096, // Client allows sending > server's 1024 cap
    })
    clients.push(c3)
    let c3CloseReason = ''
    c3.onClose((reason) => {
      c3CloseReason = reason ?? ''
    })
    await c3.open()
    await c3.sendRaw(JSON.stringify({ type: 'ping', ts: 1, pad: 'x'.repeat(2048) }))
    await waitFor(() => c3CloseReason.length > 0, 5000, 'c3 closed after oversized frame')
    expect(c3CloseReason).toContain('maxFrameBytes')
  })

  it('delivers final frame reliably across sendFrame -> closeConnection without frame-loss race', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowAnyPeer: true,
    })
    servers.push(server)
    await server.start()

    server.onChannel((ch) => {
      ch.onFrame((frame) => {
        if (frame.type === 'hello') {
          // Immediately fire send() followed by close() without delay (worst-case race)
          void ch.send({
            type: 'hello:ack',
            ok: false,
            protocolVersion: PROTOCOL_VERSION,
            error: { code: 'TRUST_TIER_FORBIDDEN', message: 'Denied immediately before close' },
          })
          void ch.close()
        }
      })
    })

    // Repeat 5 times to catch intermittent QUIC flush/close races
    for (let i = 0; i < 5; i += 1) {
      const client = new IrohClientTransport({ ticket: server.ticket, relayMode: 'disabled' })
      clients.push(client)
      const frames: WireFrame[] = []
      let closeReason = ''
      client.onFrame((f) => frames.push(f))
      client.onClose((r) => {
        closeReason = r ?? ''
      })
      await client.open()
      await client.send({ type: 'hello', manifest: makeRemoteManifest(`race-client-${i}`) })

      const ack = await waitFor(
        () => frames.find((f) => f.type === 'hello:ack'),
        5000,
        `hello:ack iteration ${i}`,
      )
      expect(ack).toMatchObject({
        type: 'hello:ack',
        ok: false,
        error: { code: 'TRUST_TIER_FORBIDDEN' },
      })
      await waitFor(() => closeReason.length > 0, 5000, `client close iteration ${i}`)
      expect(closeReason).toContain('normal closure')
      await client.close()
    }
  })

  it('preserves local framing close_reason when client rejects oversized frame from server', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowAnyPeer: true,
      maxFrameBytes: 8192,
    })
    servers.push(server)
    await server.start()

    server.onChannel((ch) => {
      ch.onFrame((frame) => {
        if (frame.type === 'hello') {
          void ch.send({
            type: 'hello:ack',
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            grantedCapabilities: ['x'.repeat(2048)],
          })
        }
      })
    })

    const client = new IrohClientTransport({
      ticket: server.ticket,
      relayMode: 'disabled',
      maxFrameBytes: 512,
    })
    clients.push(client)
    let clientCloseReason = ''
    client.onClose((r) => {
      clientCloseReason = r ?? ''
    })
    await client.open()
    await client.send({ type: 'hello', manifest: makeRemoteManifest('small-cap-client') })

    await waitFor(() => clientCloseReason.length > 0, 5000, 'client close on oversized server frame')
    expect(clientCloseReason).toContain('maxFrameBytes')
    expect(clientCloseReason).not.toBe('closed')
  })

  it('prevents revokePeer TOCTOU bypass during concurrent connection setup', async () => {
    const server = new IrohServerEndpoint({ relayMode: 'disabled' })
    servers.push(server)
    await server.start()

    const liveChannels = new Set<string>()
    server.onChannel((ch) => {
      liveChannels.add(ch.remoteEndpointId)
      ch.onFrame((frame) => {
        if (frame.type === 'ping') {
          void ch.send({ type: 'pong', ts: frame.ts }).catch(() => {})
        }
      })
      ch.onClose(() => {
        liveChannels.delete(ch.remoteEndpointId)
      })
    })

    // Repeatedly race client.open() against server.revokePeer():
    // Once revokePeer() settles, the peer MUST NOT remain live or receive pongs.
    for (let i = 0; i < 6; i += 1) {
      const peerKey = loadOrCreateSecretKeyHex()
      const peerId = deriveEndpointIdFromSecretKeyHex(peerKey)
      expect(peerId).toMatch(/^[0-9a-f]{64}$/)

      await server.allowPeer(peerId)
      const client = new IrohClientTransport({
        ticket: server.ticket,
        secretKeyHex: peerKey,
        relayMode: 'disabled',
      })
      clients.push(client)

      const pongs: WireFrame[] = []
      let closed = false
      client.onFrame((f) => {
        if (f.type === 'pong') pongs.push(f)
      })
      client.onClose(() => {
        closed = true
      })

      // Fire open() and revokePeer() concurrently with slight staggered delays
      const openPromise = client.open().catch(() => 'open-failed')
      if (i % 2 === 1) {
        await new Promise((r) => setTimeout(r, 5))
      }
      await server.revokePeer(peerId)
      const openRes = await openPromise

      if (openRes !== 'open-failed') {
        // Even if open() beat revokePeer() by a hair, the connection must be closed and unusable
        await waitFor(() => closed, 5000, `revoked client closed (iter ${i})`)
        await expect(client.send({ type: 'ping', ts: i })).rejects.toThrow()
      }
      await waitFor(() => !liveChannels.has(peerId), 5000, `server cleaned up peer (iter ${i})`)
      expect(pongs).toHaveLength(0)
      await client.close()
    }
  })

  it('preserves strict FIFO ordering across concurrent client.send() calls and delivers all frames before client.close()', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowAnyPeer: true,
    })
    servers.push(server)
    await server.start()

    let received: number[] = []
    server.onChannel((ch) => {
      ch.onFrame((f) => {
        if (f.type === 'ping') {
          received.push(f.ts)
        }
      })
    })

    for (let run = 0; run < 3; run += 1) {
      received = []
      const client = new IrohClientTransport({ ticket: server.ticket, relayMode: 'disabled' })
      clients.push(client)
      await client.open()

      const ops: Promise<void>[] = []
      for (let i = 1; i <= 50; i += 1) {
        ops.push(client.send({ type: 'ping', ts: i }))
      }
      ops.push(client.close())
      await Promise.all(ops)

      await waitFor(() => received.length === 50, 5000, `all 50 client frames (run ${run})`)
      expect(received).toEqual(Array.from({ length: 50 }, (_, idx) => idx + 1))
    }
  })

  it('deduplicates concurrent IrohServerEndpoint.start() calls without leaking endpoints', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowAnyPeer: true,
    })
    servers.push(server)

    await Promise.all([server.start(), server.start()])
    expect(server.endpointId).toBeTruthy()
    expect(server.ticket).toBeTruthy()

    await server.stop()
  })

  it('validates relayMode custom/disabled strictly fail-closed without falling back to public n0 relay', async () => {
    const emptyCustom = new IrohServerEndpoint({ relayMode: 'custom', relayUrls: [] })
    await expect(emptyCustom.start()).rejects.toThrow(/relayUrls/i)

    const missingCustom = new IrohServerEndpoint({ relayMode: 'custom' })
    await expect(missingCustom.start()).rejects.toThrow(/relayUrls/i)

    const badScheme = new IrohServerEndpoint({
      relayMode: 'custom',
      relayUrls: ['ftp://relay.example.com'],
    })
    await expect(badScheme.start()).rejects.toThrow(/scheme/i)

    const disabledWithUrls = new IrohServerEndpoint({
      relayMode: 'disabled',
      relayUrls: ['https://relay.example.com'],
    })
    await expect(disabledWithUrls.start()).rejects.toThrow(/disabled/i)

    // Valid custom relay URL binds cleanly using custom RelayMap (never falls back to n0)
    const validCustom = new IrohServerEndpoint({
      relayMode: 'custom',
      relayUrls: ['https://127.0.0.1:1'],
    })
    servers.push(validCustom)
    await validCustom.start()
    const parsed = decodeIrohTicket(validCustom.ticket)
    expect(parsed.endpointId).toBe(validCustom.endpointId)
    expect(parsed.relayUrls.every((u) => !u.includes('n0.iroh.link'))).toBe(true)

    const badClient = new IrohClientTransport({
      ticket: validCustom.ticket,
      relayMode: 'custom',
      relayUrls: [],
    })
    await expect(badClient.open()).rejects.toThrow(/relayUrls/i)
  })
})
