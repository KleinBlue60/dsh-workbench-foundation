import { createConnection } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import { DeviceNode, WsClientTransport } from '@workbench/node-sdk'
import {
  DeviceCapabilityBus,
  IrohGatewayBridge,
  StdioNodeHost,
  TenantWebManager,
  WsGatewayServer,
  buildMinimalEnvWhitelist,
  buildSanitizedChildEnv,
  cleanupDirectorySafe,
  type IrohEndpointLike,
} from '../src/index.js'

function rawHttpRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolveReq, rejectReq) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest)
    })
    let data = ''
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8')
    })
    socket.on('end', () => resolveReq(data))
    socket.on('error', rejectReq)
    socket.setTimeout(3000, () => {
      socket.destroy()
      resolveReq(data)
    })
  })
}

function makeManifest(nodeId: string): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId,
    name: `Node ${nodeId}`,
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [{ id: 'ping.echo', kind: 'command', description: 'Echo', exposeToAgent: true }],
  }
}

describe('@workbench/dsh-gateway R0-A2 ws, stdio, tenant-web & iroh hardening', () => {
  const servers: WsGatewayServer[] = []
  const buses: DeviceCapabilityBus[] = []
  const hosts: StdioNodeHost[] = []
  const managers: TenantWebManager[] = []
  const bridges: IrohGatewayBridge[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    await Promise.all(bridges.map((b) => b.stop()))
    await Promise.all(managers.map((m) => m.stopAll()))
    await Promise.all(hosts.map((h) => h.stopAll()))
    await Promise.all(servers.map((s) => s.stop()))
    await Promise.all(buses.map((b) => b.dispose()))
    bridges.length = 0
    managers.length = 0
    hosts.length = 0
    servers.length = 0
    buses.length = 0
    for (const dir of tempDirs.splice(0)) {
      cleanupDirectorySafe(dir)
    }
  })

  it('validates Host across /health, /nodes, /ws, enforces Cache-Control: no-store, splits adminToken vs nodeTokens, and never echoes wb-token in HTTP 101', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    const gw = new WsGatewayServer(bus, {
      host: '127.0.0.1',
      port: 0,
      adminToken: 'admin-super-secret',
      nodeTokens: {
        alice: 'alice-node-secret',
        bob: 'bob-node-secret',
      },
    })
    servers.push(gw)
    await gw.start()

    // 1. Host header validation on /health, /nodes, and /ws upgrade
    const badHealthHost = await rawHttpRequest(
      gw.port,
      'GET /health HTTP/1.1\r\nHost: evil.attacker.example\r\nConnection: close\r\n\r\n',
    )
    expect(badHealthHost).toContain('403')
    expect(badHealthHost).toContain('FORBIDDEN_HOST')

    const badNodesHost = await rawHttpRequest(
      gw.port,
      `GET /nodes HTTP/1.1\r\nHost: evil.attacker.example\r\nAuthorization: Bearer admin-super-secret\r\nConnection: close\r\n\r\n`,
    )
    expect(badNodesHost).toContain('403')

    const badUpgradeHost = await rawHttpRequest(
      gw.port,
      'GET /ws HTTP/1.1\r\nHost: evil.attacker.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer alice-node-secret\r\n\r\n',
    )
    expect(badUpgradeHost).toContain('403')

    // 2. adminToken vs nodeTokens separation + Cache-Control: no-store on /nodes
    const nodeTokOnNodes = await fetch(`http://127.0.0.1:${gw.port}/nodes`, {
      headers: { Authorization: 'Bearer alice-node-secret' },
    })
    expect(nodeTokOnNodes.status).toBe(401)

    const adminOnNodes = await fetch(`http://127.0.0.1:${gw.port}/nodes`, {
      headers: { Authorization: 'Bearer admin-super-secret' },
    })
    expect(adminOnNodes.status).toBe(200)
    expect(adminOnNodes.headers.get('cache-control')).toBe('no-store')

    // adminToken rejected on /ws when nodeTokens is configured
    const adminWs = new WsClientTransport({ url: gw.wsUrl, authToken: 'admin-super-secret' })
    await expect(adminWs.open()).rejects.toThrow(/401/)

    // 3. RFC 6455 subprotocol auth: raw HTTP 101 echoes ONLY workbench.v2 (ZERO secret echo!)
    const raw101 = await new Promise<string>((resolve101, reject101) => {
      const sock = createConnection({ host: '127.0.0.1', port: gw.port }, () => {
        sock.write(
          [
            'GET /ws HTTP/1.1',
            `Host: 127.0.0.1:${gw.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Protocol: workbench.v2, wb-token.alice-node-secret',
            '',
            '',
          ].join('\r\n'),
        )
      })
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.includes('\r\n\r\n')) {
          sock.destroy()
          resolve101(buf.split('\r\n\r\n')[0]!)
        }
      })
      sock.on('error', reject101)
    })
    expect(raw101).toContain('101 Switching Protocols')
    expect(raw101).toMatch(/Sec-WebSocket-Protocol:\s*workbench\.v2\b/i)
    expect(raw101).not.toContain('alice-node-secret')
    expect(raw101).not.toContain('wb-token.')

    // 4. WsClientTransport with useSubprotocolAuth connects & binds node to tenant 'alice'
    const wsClient = new WsClientTransport({
      url: gw.wsUrl,
      authToken: 'alice-node-secret',
      useSubprotocolAuth: true,
    })
    await wsClient.open()
    expect(wsClient.negotiatedProtocol).toBe('workbench.v2')

    const node = new DeviceNode({ manifest: makeManifest('alice-ws-node') })
    node.handleCommand('ping.echo', (p) => ({ echoed: p }))
    const disconnect = await node.connect(wsClient)

    expect(bus.listNodes('alice').map((n) => n.manifest.nodeId)).toEqual(['alice-ws-node'])
    expect(bus.listNodes('bob')).toEqual([])
    expect(await bus.invoke('alice-ws-node', 'ping.echo', { x: 1 }, undefined, 5000, 'alice')).toEqual({
      echoed: { x: 1 },
    })

    await disconnect()
  })

  it('drains heavy child.stderr without deadlocking and strips dangerous env vars in StdioNodeHost', async () => {
    const cleanEnv = buildSanitizedChildEnv({
      PATH: '/usr/bin',
      NODE_OPTIONS: '--require /evil.js',
      LD_PRELOAD: '/evil.so',
      ELECTRON_RUN_AS_NODE: '1',
      DSH_SECRET: 'secret',
      OPENAI_API_KEY: 'sk-123',
      DEEPSEEK_API_KEY: 'ds-123',
      AWS_SECRET_ACCESS_KEY: 'aws-123',
      SAFE_VAR: 'keep-me',
    })
    expect(cleanEnv.PATH).toBe('/usr/bin')
    expect(cleanEnv.SAFE_VAR).toBe('keep-me')
    for (const forbidden of [
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'ELECTRON_RUN_AS_NODE',
      'DSH_SECRET',
      'OPENAI_API_KEY',
      'DEEPSEEK_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
    ]) {
      expect(cleanEnv[forbidden]).toBeUndefined()
    }

    // Spawn a stdio child that blasts 128 KiB to stderr before responding to RPC
    const tmpDir = mkdtempSync(resolve(tmpdir(), 'dsh-stdio-stderr-'))
    tempDirs.push(tmpDir)
    const noisyNodeScript = resolve(tmpDir, 'noisy-stderr-node.mjs')
    writeFileSync(
      noisyNodeScript,
      `
      import readline from 'node:readline';
      // Blast 128 KiB to stderr (far exceeding 4-64 KiB OS pipe buffer)
      for (let i = 0; i < 128; i++) {
        process.stderr.write('E'.repeat(1024) + '\\n');
      }
      const manifest = {
        protocolVersion: '2.0.0',
        nodeId: 'noisy-node',
        name: 'Noisy Stderr Node',
        version: '0.2.0',
        trustTier: 'isolated-proc',
        provides: [{ id: 'noisy.ping', kind: 'command', description: 'Ping' }],
      };
      process.stdout.write(JSON.stringify({ type: 'hello', manifest }) + '\\n');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const frame = JSON.parse(line);
        if (frame.type === 'rpc:req') {
          for (let i = 0; i < 64; i++) process.stderr.write('X'.repeat(1024) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'rpc:res', id: frame.id, ok: true, data: { alive: true } }) + '\\n');
        }
      });
      `,
      'utf8',
    )

    const bus = new DeviceCapabilityBus()
    buses.push(bus)
    const host = new StdioNodeHost(bus)
    hosts.push(host)

    let drainedBytes = 0
    const manifest = await host.startNode({
      id: 'noisy-node',
      command: process.execPath,
      args: [noisyNodeScript],
      onStderr: (chunk) => {
        drainedBytes += chunk.length
      },
    })
    expect(manifest.nodeId).toBe('noisy-node')
    expect(await bus.invoke('noisy-node', 'noisy.ping', {}, undefined, 5000)).toEqual({ alive: true })
    expect(drainedBytes).toBeGreaterThanOrEqual(128 * 1024)
  })

  it('hardens TenantWebManager: minimal env whitelist, partial-chunk ?token= assembly, and stopTenant in-flight abort', async () => {
    const env = buildMinimalEnvWhitelist(
      '/tmp/tenant-a',
      { command: 'node', argsPrefix: [] },
      { TENANT_OPT: 'ok', DSH_HOME: '/evil' },
      {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-host-secret',
        DSH_HOST_TOKEN: 'dsh-secret',
        NODE_OPTIONS: '--inspect',
        RANDOM_HOST_SECRET: 'nope',
      },
    )
    expect(env.DSH_HOME).toBe('/tmp/tenant-a')
    expect(env.PATH).toBe('/usr/bin')
    expect(env.TENANT_OPT).toBe('ok')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.DSH_HOST_TOKEN).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.RANDOM_HOST_SECRET).toBeUndefined()

    // 1. Split ?token= across two delayed stdout chunks -> must NOT truncate token
    const baseDir = mkdtempSync(resolve(tmpdir(), 'dsh-twm-hardening-'))
    tempDirs.push(baseDir)
    const splitScript = resolve(baseDir, 'split-url.mjs')
    writeFileSync(
      splitScript,
      `
      process.stdout.write('dsh web ready at http://127.0.0.1:41234/?token=first-half');
      setTimeout(() => {
        process.stdout.write('-second-half-complete\\n');
      }, 40);
      setInterval(() => {}, 10000);
      `,
      'utf8',
    )

    const mgr = new TenantWebManager({
      baseHomeDir: resolve(baseDir, 'homes'),
      dshCommand: { command: process.execPath, argsPrefix: [splitScript] },
    })
    managers.push(mgr)

    const st = await mgr.startTenant({ tenantId: 'split-test', port: 41234 })
    expect(st.token).toBe('first-half-second-half-complete')
    await mgr.stopTenant('split-test')

    // 2. stopTenant while startTenant is still in flight aborts cleanly
    const slowScript = resolve(baseDir, 'slow-boot.mjs')
    writeFileSync(
      slowScript,
      `
      setTimeout(() => {
        console.log('dsh web ready at http://127.0.0.1:41235/?token=late-token');
      }, 2000);
      setInterval(() => {}, 10000);
      `,
      'utf8',
    )
    const mgr2 = new TenantWebManager({
      baseHomeDir: resolve(baseDir, 'homes2'),
      dshCommand: { command: process.execPath, argsPrefix: [slowScript] },
    })
    managers.push(mgr2)

    const startPromise = mgr2.startTenant({ tenantId: 'abort-me', port: 41235 })
    const startRejection = expect(startPromise).rejects.toThrow(/TENANT_WEB_STOPPED/)
    await new Promise((r) => setTimeout(r, 80))
    await mgr2.stopTenant('abort-me')
    await startRejection
    expect(mgr2.getTenantStatus('abort-me')).toBeUndefined()
  })

  it('orders IrohGatewayBridge.allowPeer before map mutation and evicts active bus nodes on revokePeer', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    let emitChannel: ((ch: TransportChannel) => void) | undefined
    let shouldFailAllow = true
    const allowed: string[] = []

    const endpoint: IrohEndpointLike = {
      endpointId: 'gw-peer',
      ticket: 'gw-ticket',
      async start() {},
      async stop() {},
      onChannel(h) {
        emitChannel = h
        return () => {
          emitChannel = undefined
        }
      },
      async allowPeer(id) {
        if (shouldFailAllow) throw new Error('NATIVE_ALLOW_FAILED')
        allowed.push(id)
      },
      async revokePeer(id) {
        const idx = allowed.indexOf(id)
        if (idx >= 0) allowed.splice(idx, 1)
      },
      async listAllowedPeers() {
        return [...allowed]
      },
    }

    const bridge = new IrohGatewayBridge(
      bus,
      { enabled: true, peerTenants: {} },
      endpoint,
    )
    bridges.push(bridge)
    await bridge.start()

    // 1. Failing allowPeer must NOT mutate peerTenantsMap
    await expect(
      bridge.allowPeer('peer-abc', { tenantId: 'alice', tunnelTargetPort: 42001 }),
    ).rejects.toThrow(/NATIVE_ALLOW_FAILED/)
    expect(bridge.getPeerTunnelTargetPort('peer-abc')).toBeUndefined()

    // 2. Succeeding allowPeer records binding, attaches node, and revokePeer evicts active bus node & fails in-flight RPC
    shouldFailAllow = false
    await bridge.allowPeer('peer-abc', { tenantId: 'alice', tunnelTargetPort: 42001 })
    expect(bridge.getPeerTunnelTargetPort('peer-abc')).toBe(42001)

    const frames = new Set<(f: WireFrame) => void>()
    const closes = new Set<(r?: string) => void>()
    let closedCount = 0
    let onRpcSent!: () => void
    const rpcSentPromise = new Promise<void>((resolveSent) => {
      onRpcSent = resolveSent
    })
    const fakeCh = {
      kind: 'iroh',
      remoteEndpointId: 'peer-abc',
      async send(frame: WireFrame) {
        if (frame.type === 'rpc:req') onRpcSent()
      },
      onFrame(fn: (f: WireFrame) => void) {
        frames.add(fn)
        return () => frames.delete(fn)
      },
      onClose(fn: (r?: string) => void) {
        closes.add(fn)
        return () => closes.delete(fn)
      },
      async close() {
        closedCount += 1
        for (const fn of closes) fn('closed')
      },
    } as TransportChannel & { remoteEndpointId: string }

    emitChannel?.(fakeCh)
    for (const fn of frames) {
      fn({ type: 'hello', manifest: makeManifest('alice-iroh-node') })
    }
    await new Promise((r) => setTimeout(r, 20))
    expect(bus.listNodes('alice').map((n) => n.manifest.nodeId)).toEqual(['alice-iroh-node'])

    const inFlightRpc = bus.invoke('alice-iroh-node', 'ping.echo', {}, undefined, 10_000, 'alice')
    await rpcSentPromise
    await bridge.revokePeer('peer-abc')

    await expect(inFlightRpc).rejects.toThrow(/NODE_DISCONNECTED/)
    expect(bus.listNodes('alice')).toEqual([])
    expect(closedCount).toBeGreaterThanOrEqual(1)
  })
})
