import { createServer, connect, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type WireFrame } from '@workbench/protocol'
import {
  IrohClientTransport,
  IrohServerEndpoint,
  IrohTunnelClient,
  PAIRING_ALPN,
  decodeIrohTicket,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from '../src/index.js'

async function waitFor<T>(
  predicate: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 8000,
  label = 'condition',
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

describe('@workbench/transport-iroh R3 core hardening via native addon', () => {
  const servers: IrohServerEndpoint[] = []
  const clients: IrohClientTransport[] = []
  const tunnels: IrohTunnelClient[] = []
  const tcpServers: Server[] = []

  afterEach(async () => {
    await Promise.all(tunnels.map((t) => t.stop()))
    await Promise.all(clients.map((c) => c.close()))
    await Promise.all(servers.map((s) => s.stop()))
    await Promise.all(
      tcpServers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    )
    tunnels.length = 0
    clients.length = 0
    servers.length = 0
    tcpServers.length = 0
  })

  it('rejects non-loopback localHost in IrohTunnelClient and caps ticket addrs <= 4 (QR V20-M <= 666B)', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      tunnel: { enabled: true },
    })
    servers.push(server)
    await server.start()

    expect(server.ticket.length).toBeLessThanOrEqual(666)
    expect(decodeIrohTicket(server.ticket).addrs.length).toBeLessThanOrEqual(4)
    expect(server.tunnelTicket!.length).toBeLessThanOrEqual(666)
    expect(decodeIrohTicket(server.tunnelTicket!).addrs.length).toBeLessThanOrEqual(4)

    const pairTicket = await server.openPairingWindow('pair-window-secret-1', 60_000)
    expect(decodeIrohTicket(pairTicket).alpn).toBe(PAIRING_ALPN)
    expect(pairTicket.length).toBeLessThanOrEqual(666)
    expect(server.listPendingPairings()).toEqual([])
    server.closePairingWindow()

    for (const badHost of ['0.0.0.0', '::', '192.168.1.5']) {
      const badTunnel = new IrohTunnelClient({
        ticket: server.tunnelTicket!,
        localHost: badHost,
        relayMode: 'disabled',
      })
      await expect(badTunnel.start()).rejects.toThrow(/NON_LOOPBACK_HOST_FORBIDDEN/)
    }
  })

  it('supports priority send (control vs telemetry datagram) and exposes pathKind & rttMs', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowAnyPeer: true,
    })
    servers.push(server)
    await server.start()

    const receivedControl: WireFrame[] = []
    const receivedTelem: WireFrame[] = []
    let serverConnId = 0
    server.onChannel((ch) => {
      serverConnId = ch.connId
      ch.onFrame((f) => {
        if (f.type === 'stream:data') {
          receivedTelem.push(f)
        } else {
          receivedControl.push(f)
        }
      })
    })

    const client = new IrohClientTransport({
      ticket: server.ticket,
      relayMode: 'disabled',
    })
    clients.push(client)
    await client.open()

    const clientPath = await client.getPathInfo()
    expect(clientPath).toBeDefined()
    expect(clientPath!.pathKind).toBe('direct')
    expect(clientPath!.rttMs).toBeGreaterThanOrEqual(0)

    for (let seq = 1; seq <= 15; seq += 1) {
      await client.send(
        {
          type: 'stream:data',
          channelId: 'arm-ch',
          streamId: 'arm.telemetry',
          seq,
          encoding: 'json',
          payload: { j0: seq },
        },
        { priority: 'telemetry' },
      )
    }
    await client.send(
      {
        type: 'rpc:req',
        id: 'estop-req',
        targetNodeId: 'arm-1',
        method: 'arm.estop',
        params: { reason: 'test' },
      },
      { priority: 'control' },
    )

    await waitFor(
      () =>
        receivedControl.some((f) => f.type === 'rpc:req' && f.method === 'arm.estop') &&
        receivedTelem.length > 0,
      5000,
      'control + telemetry frames received',
    )

    const serverPath = await server.getConnectionPathInfo(serverConnId)
    expect(serverPath?.pathKind).toBe('direct')
    expect(serverPath?.rttMs).toBeGreaterThanOrEqual(0)
  })

  it('transfers simultaneous full-duplex TCP streams without deadlock and stops on PEER_REVOKED when stopOnForbidden=true', async () => {
    const BYTES = 256 * 1024
    let serverReadBytes = 0

    const fullDuplexBackend = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on('data', (chunk) => {
        serverReadBytes += chunk.length
      })
      const block = Buffer.alloc(16 * 1024, 0x5a)
      let written = 0
      const pump = () => {
        while (written < BYTES) {
          const slice = block.subarray(0, Math.min(block.length, BYTES - written))
          written += slice.length
          if (!sock.write(slice)) {
            sock.once('drain', pump)
            return
          }
        }
        sock.end()
      }
      pump()
    })
    tcpServers.push(fullDuplexBackend)
    await new Promise<void>((resolve) => fullDuplexBackend.listen(0, '127.0.0.1', resolve))
    const addr = fullDuplexBackend.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind backend')

    const peerKey = loadOrCreateSecretKeyHex()
    const peerId = deriveEndpointIdFromSecretKeyHex(peerKey)

    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowedPeerIds: [peerId],
      tunnel: {
        enabled: true,
        peerTargets: { [peerId]: addr.port },
      },
    })
    servers.push(server)
    await server.start()

    const tunnel = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: peerKey,
      relayMode: 'disabled',
      reconnect: true,
      stopOnForbidden: true,
      reconnectInitialDelayMs: 50,
    })
    tunnels.push(tunnel)
    const events: Array<{ kind: string; reason?: string }> = []
    tunnel.onEvent((e) => events.push({ kind: e.kind, reason: e.reason }))
    await tunnel.start()

    const tunnelPath = await tunnel.getPathInfo()
    expect(tunnelPath?.pathKind).toBe('direct')

    const clientReadBytes = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('full-duplex timeout')), 8000)
      const sock = connect({ host: '127.0.0.1', port: tunnel.localPort, allowHalfOpen: true })
      let readTotal = 0
      sock.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      sock.on('data', (chunk) => {
        readTotal += chunk.length
      })
      sock.once('end', () => {
        clearTimeout(timer)
        resolve(readTotal)
      })
      sock.once('connect', () => {
        const out = Buffer.alloc(16 * 1024, 0xa5)
        let sent = 0
        const push = () => {
          while (sent < BYTES) {
            const slice = out.subarray(0, Math.min(out.length, BYTES - sent))
            sent += slice.length
            if (!sock.write(slice)) {
              sock.once('drain', push)
              return
            }
          }
          sock.end()
        }
        push()
      })
    })

    await waitFor(() => serverReadBytes === BYTES, 5000, 'server received all 256 KiB')
    expect(clientReadBytes).toBe(BYTES)
    expect(PROTOCOL_VERSION).toBeTruthy()

    // Revoking peer with stopOnForbidden=true immediately emits stopped with 0 reconnect loops
    await server.revokePeer(peerId)
    await waitFor(() => events.some((e) => e.kind === 'stopped'), 5000, 'tunnel stopped on revoke')
    expect(events.filter((e) => e.kind === 'reconnecting')).toHaveLength(0)
    expect(events.find((e) => e.kind === 'stopped')?.reason).toContain('PEER_REVOKED')
  })

  it('rejects initial start() with PEER_NOT_ALLOWED and TUNNEL_TARGET_FORBIDDEN when stopOnForbidden=true', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      tunnel: { enabled: true },
    })
    servers.push(server)
    await server.start()

    // 1. Unlisted peer fails start() explicitly instead of returning a dead connected handle
    const stranger = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: loadOrCreateSecretKeyHex(),
      relayMode: 'disabled',
      reconnect: true,
      stopOnForbidden: true,
    })
    tunnels.push(stranger)
    const strangerEvents: string[] = []
    stranger.onEvent((e) => strangerEvents.push(e.kind))
    await expect(stranger.start()).rejects.toThrow(/PEER_NOT_ALLOWED/)
    expect(await stranger.isConnected()).toBe(false)
    expect(strangerEvents).not.toContain('connected')

    // 2. Allowed peer without a configured target fails start() with TUNNEL_TARGET_FORBIDDEN
    const noTargetKey = loadOrCreateSecretKeyHex()
    const noTargetId = deriveEndpointIdFromSecretKeyHex(noTargetKey)
    await server.allowPeer(noTargetId)
    const noTarget = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: noTargetKey,
      relayMode: 'disabled',
      reconnect: true,
      stopOnForbidden: true,
    })
    tunnels.push(noTarget)
    await expect(noTarget.start()).rejects.toThrow(/TUNNEL_TARGET_FORBIDDEN/)
    expect(await noTarget.isConnected()).toBe(false)
  })
})
