import { createServer, connect, type Server, type Socket } from 'node:net'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  IrohServerEndpoint,
  IrohTunnelClient,
  TCP_TUNNEL_ALPN,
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

async function listenHttp(label: string): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ label, method: req.method, url: req.url, host: req.headers.host, body }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server')
  return { server, port: addr.port }
}

async function httpGetJson(
  port: number,
  path: string,
  headers?: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as Record<string, unknown>
}

async function openTcp(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: '127.0.0.1', port })
    const onErr = (err: Error) => {
      sock.destroy()
      reject(err)
    }
    sock.once('error', onErr)
    sock.once('connect', () => {
      sock.removeListener('error', onErr)
      resolve(sock)
    })
  })
}

async function waitSocketClose(sock: Socket, timeoutMs = 4000): Promise<boolean> {
  if (sock.destroyed) return true
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    const done = () => {
      clearTimeout(timer)
      resolve(true)
    }
    sock.once('close', done)
    sock.once('end', done)
    sock.once('error', done)
  })
}

describe('@workbench/transport-iroh TCP tunnel (workbench/tcp-tunnel/v1)', () => {
  const servers: IrohServerEndpoint[] = []
  const clients: IrohTunnelClient[] = []
  const httpServers: HttpServer[] = []
  const tcpServers: Server[] = []

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.stop()))
    await Promise.all(servers.map((s) => s.stop()))
    await Promise.all(
      httpServers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    )
    await Promise.all(
      tcpServers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    )
    clients.length = 0
    servers.length = 0
    httpServers.length = 0
    tcpServers.length = 0
  })

  it('exposes separate tunnel ALPN ticket and enforces fail-closed allowlist and target mapping', async () => {
    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      tunnel: { enabled: true },
    })
    servers.push(server)
    await server.start()

    expect(decodeIrohTicket(server.ticket).alpn).toBe('workbench/v2')
    expect(server.tunnelTicket).toBeTruthy()
    expect(decodeIrohTicket(server.tunnelTicket!).alpn).toBe(TCP_TUNNEL_ALPN)

    // Rejects wrong ALPN ticket immediately
    expect(
      () => new IrohTunnelClient({ ticket: server.ticket, relayMode: 'disabled' }),
    ).toThrow(/INVALID_TUNNEL_ALPN/)

    // Rejects custom relayMode without relayUrls fail-closed
    const badRelay = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      relayMode: 'custom',
      relayUrls: [],
    })
    await expect(badRelay.start()).rejects.toThrow(/relayUrls/i)

    // Unlisted peer is rejected fail-closed
    const strangerKey = loadOrCreateSecretKeyHex()
    const stranger = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: strangerKey,
      relayMode: 'disabled',
      reconnect: false,
    })
    clients.push(stranger)
    const strangerEvents: string[] = []
    stranger.onEvent((e) => strangerEvents.push(`${e.kind}:${e.reason ?? ''}`))
    await stranger.start()
    await waitFor(
      () => strangerEvents.find((s) => s.startsWith('stopped:')),
      5000,
      'stranger rejected',
    )
    expect(strangerEvents.join('|')).toContain('PEER_NOT_ALLOWED')
    await stranger.stop()

    // Allowed peer without a tunnel target port is rejected fail-closed
    const noTargetKey = loadOrCreateSecretKeyHex()
    const noTargetId = deriveEndpointIdFromSecretKeyHex(noTargetKey)
    await server.allowPeer(noTargetId)
    const noTarget = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: noTargetKey,
      relayMode: 'disabled',
      reconnect: false,
    })
    clients.push(noTarget)
    const noTargetEvents: string[] = []
    noTarget.onEvent((e) => noTargetEvents.push(`${e.kind}:${e.reason ?? ''}`))
    await noTarget.start()
    await waitFor(
      () => noTargetEvents.find((s) => s.startsWith('stopped:')),
      5000,
      'no-target peer rejected',
    )
    expect(noTargetEvents.join('|')).toContain('TUNNEL_TARGET_FORBIDDEN')
  })

  it('forwards bidirectional HTTP payloads and server-speaks-first TCP streams faithfully', async () => {
    const http = await listenHttp('tenant-http')
    httpServers.push(http.server)

    const bannerServer = createServer((sock) => {
      sock.write('HELLO-FIRST\n')
      sock.on('data', (chunk) => sock.write(chunk))
    })
    tcpServers.push(bannerServer)
    await new Promise<void>((resolve) => bannerServer.listen(0, '127.0.0.1', resolve))
    const bannerAddr = bannerServer.address()
    if (!bannerAddr || typeof bannerAddr === 'string') throw new Error('Failed to bind banner TCP')

    const peerHttpKey = loadOrCreateSecretKeyHex()
    const peerHttpId = deriveEndpointIdFromSecretKeyHex(peerHttpKey)
    const peerBannerKey = loadOrCreateSecretKeyHex()
    const peerBannerId = deriveEndpointIdFromSecretKeyHex(peerBannerKey)

    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowedPeerIds: [peerHttpId, peerBannerId],
      tunnel: {
        enabled: true,
        peerTargets: {
          [peerHttpId]: http.port,
          [peerBannerId]: bannerAddr.port,
        },
      },
    })
    servers.push(server)
    await server.start()

    const httpClient = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: peerHttpKey,
      relayMode: 'disabled',
    })
    const bannerClient = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: peerBannerKey,
      relayMode: 'disabled',
    })
    clients.push(httpClient, bannerClient)
    await Promise.all([httpClient.start(), bannerClient.start()])

    // HTTP GET & POST with binary/large payload
    const getData = await httpGetJson(httpClient.localPort, '/hello?x=1')
    expect(getData).toMatchObject({ label: 'tenant-http', method: 'GET', url: '/hello?x=1' })

    const largeBody = 'A'.repeat(128 * 1024)
    const postRes = await fetch(`http://127.0.0.1:${httpClient.localPort}/upload`, {
      method: 'POST',
      body: largeBody,
    })
    expect(postRes.ok).toBe(true)
    const postJson = (await postRes.json()) as { body: string }
    expect(postJson.body.length).toBe(largeBody.length)

    // Server-speaks-first TCP stream triggers immediately without waiting for client bytes
    const tcpSock = await openTcp(bannerClient.localPort)
    try {
      const banner = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('banner timeout')), 4000)
        tcpSock.once('data', (d) => {
          clearTimeout(timer)
          resolve(d.toString('utf8'))
        })
      })
      expect(banner).toBe('HELLO-FIRST\n')

      tcpSock.write('ping-echo')
      const echoed = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('echo timeout')), 4000)
        tcpSock.once('data', (d) => {
          clearTimeout(timer)
          resolve(d.toString('utf8'))
        })
      })
      expect(echoed).toBe('ping-echo')
    } finally {
      tcpSock.destroy()
    }
  })

  it('enforces per-peer concurrent stream cap and idle timeout cleanup', async () => {
    const holdServer = createServer(() => {
      // Intentionally keep socket open and silent
    })
    tcpServers.push(holdServer)
    await new Promise<void>((resolve) => holdServer.listen(0, '127.0.0.1', resolve))
    const holdAddr = holdServer.address()
    if (!holdAddr || typeof holdAddr === 'string') throw new Error('Failed to bind hold server')

    const peerKey = loadOrCreateSecretKeyHex()
    const peerId = deriveEndpointIdFromSecretKeyHex(peerKey)

    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowedPeerIds: [peerId],
      tunnel: {
        enabled: true,
        maxStreamsPerPeer: 2,
        idleTimeoutMs: 300,
        peerTargets: { [peerId]: holdAddr.port },
      },
    })
    servers.push(server)
    await server.start()

    const client = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: peerKey,
      relayMode: 'disabled',
      idleTimeoutMs: 5000, // Keep client timeout higher so server enforces idle timeout
    })
    clients.push(client)
    await client.start()

    const s1 = await openTcp(client.localPort)
    const s2 = await openTcp(client.localPort)
    await waitFor(
      async () => (await server.getActiveTunnelStreamCount(peerId)) === 2,
      5000,
      '2 active streams',
    )

    // 3rd stream exceeds maxStreamsPerPeer=2 and is rejected without dropping s1/s2
    const s3 = await openTcp(client.localPort)
    const s3Closed = await waitSocketClose(s3, 3000)
    expect(s3Closed).toBe(true)
    expect(await server.getActiveTunnelStreamCount(peerId)).toBeLessThanOrEqual(2)

    // Idle timeout closes s1 and s2 cleanly and frees slots back to 0
    const [s1Closed, s2Closed] = await Promise.all([
      waitSocketClose(s1, 3000),
      waitSocketClose(s2, 3000),
    ])
    expect(s1Closed).toBe(true)
    expect(s2Closed).toBe(true)
    await waitFor(
      async () => (await server.getActiveTunnelStreamCount(peerId)) === 0,
      5000,
      'stream slots released on idle timeout',
    )
    s1.destroy()
    s2.destroy()
    s3.destroy()
  })

  it('synchronously aborts streams on revokePeer and auto-reconnects on same localPort once re-allowed', async () => {
    const http = await listenHttp('reconnect-target')
    httpServers.push(http.server)

    const holdServer = createServer((sock) => {
      sock.write('OPEN\n')
    })
    tcpServers.push(holdServer)
    await new Promise<void>((resolve) => holdServer.listen(0, '127.0.0.1', resolve))
    const holdAddr = holdServer.address()
    if (!holdAddr || typeof holdAddr === 'string') throw new Error('Failed to bind hold server')

    const peerKey = loadOrCreateSecretKeyHex()
    const peerId = deriveEndpointIdFromSecretKeyHex(peerKey)

    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowedPeerIds: [peerId],
      tunnel: {
        enabled: true,
        peerTargets: { [peerId]: holdAddr.port },
      },
    })
    servers.push(server)
    await server.start()

    const client = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: peerKey,
      relayMode: 'disabled',
      reconnect: true,
      reconnectInitialDelayMs: 80,
      reconnectMaxDelayMs: 250,
    })
    clients.push(client)

    const events: Array<{ kind: string; attempt?: number }> = []
    client.onEvent((e) => events.push({ kind: e.kind, attempt: e.attempt }))
    await client.start()
    const stableLocalPort = client.localPort

    const activeSock = await openTcp(stableLocalPort)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('OPEN banner timeout')), 4000)
      activeSock.once('data', () => {
        clearTimeout(t)
        resolve()
      })
    })
    expect(await server.getActiveTunnelStreamCount(peerId)).toBe(1)

    // Revoke peer -> stream disconnects synchronously and client transitions to reconnecting
    await server.revokePeer(peerId)
    expect(await waitSocketClose(activeSock, 3000)).toBe(true)
    await waitFor(
      async () => (await server.getActiveTunnelStreamCount(peerId)) === 0,
      4000,
      'zero active streams after revoke',
    )
    await waitFor(
      () => events.some((e) => e.kind === 'reconnecting'),
      5000,
      'client reconnecting event',
    )
    activeSock.destroy()

    // Re-authorize peer to HTTP server -> client auto-reconnects on the SAME localPort
    const prevConnectedCount = events.filter((e) => e.kind === 'connected').length
    await server.setPeerTunnelTarget(peerId, http.port)
    await server.allowPeer(peerId)
    await waitFor(
      () => events.filter((e) => e.kind === 'connected').length > prevConnectedCount,
      8000,
      'client auto-reconnected',
    )

    const res = await httpGetJson(stableLocalPort, '/after-reconnect')
    expect(res).toMatchObject({ label: 'reconnect-target', url: '/after-reconnect' })
    expect(client.localPort).toBe(stableLocalPort)
  })

  it('prevents cross-tenant port penetration even with forged HTTP Host/absolute-URI headers', async () => {
    const aliceHttp = await listenHttp('alice-only')
    const bobHttp = await listenHttp('bob-only')
    httpServers.push(aliceHttp.server, bobHttp.server)

    const aliceKey = loadOrCreateSecretKeyHex()
    const aliceId = deriveEndpointIdFromSecretKeyHex(aliceKey)
    const bobKey = loadOrCreateSecretKeyHex()
    const bobId = deriveEndpointIdFromSecretKeyHex(bobKey)

    const server = new IrohServerEndpoint({
      relayMode: 'disabled',
      allowedPeerIds: [aliceId, bobId],
      tunnel: {
        enabled: true,
        peerTargets: {
          [aliceId]: aliceHttp.port,
          [bobId]: bobHttp.port,
        },
      },
    })
    servers.push(server)
    await server.start()

    const aliceClient = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: aliceKey,
      relayMode: 'disabled',
    })
    const bobClient = new IrohTunnelClient({
      ticket: server.tunnelTicket!,
      secretKeyHex: bobKey,
      relayMode: 'disabled',
    })
    clients.push(aliceClient, bobClient)
    await Promise.all([aliceClient.start(), bobClient.start()])

    // Forged Host header pointing to Bob's port still strictly hits Alice's loopback port
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port: aliceClient.localPort })
      let data = ''
      sock.once('error', reject)
      sock.on('data', (c) => {
        data += c.toString('utf8')
      })
      sock.once('end', () => resolve(data))
      sock.write(
        `GET http://127.0.0.1:${bobHttp.port}/steal HTTP/1.1\r\nHost: 127.0.0.1:${bobHttp.port}\r\nConnection: close\r\n\r\n`,
      )
    })
    expect(rawResp).toContain('"label":"alice-only"')
    expect(rawResp).not.toContain('bob-only')

    // Bob's tunnel strictly hits Bob's port
    const bobResp = await httpGetJson(bobClient.localPort, '/whoami')
    expect(bobResp).toMatchObject({ label: 'bob-only', url: '/whoami' })
  })
})
