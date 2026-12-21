import { createConnection } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  PROTOCOL_VERSION,
  type AccessPrincipal,
  type NodeManifest,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import {
  DEFAULT_AGENT_PRINCIPAL,
  DeviceCapabilityBus,
  DshToolBridge,
  WsGatewayServer,
  type DshToolDefinition,
} from '../src/index.js'

function createMockTransportPair(): [TransportChannel, TransportChannel] {
  const aFrames = new Set<(frame: WireFrame) => void>()
  const bFrames = new Set<(frame: WireFrame) => void>()
  const aClose = new Set<(reason?: string) => void>()
  const bClose = new Set<(reason?: string) => void>()

  const make = (
    kind: string,
    myFrames: Set<(frame: WireFrame) => void>,
    peerFrames: Set<(frame: WireFrame) => void>,
    myClose: Set<(reason?: string) => void>,
    peerClose: Set<(reason?: string) => void>,
  ): TransportChannel => ({
    kind,
    async send(frame) {
      queueMicrotask(() => {
        for (const fn of peerFrames) fn(frame)
      })
    },
    onFrame(fn) {
      myFrames.add(fn)
      return () => myFrames.delete(fn)
    },
    onClose(fn) {
      myClose.add(fn)
      return () => myClose.delete(fn)
    },
    async close() {
      for (const fn of myClose) fn('closed')
      for (const fn of peerClose) fn('peer-closed')
    },
  })

  return [
    make('remote', aFrames, bFrames, aClose, bClose),
    make('remote', bFrames, aFrames, bClose, aClose),
  ]
}

function makeRemoteManifest(
  nodeId: string,
  extraProvides: NodeManifest['provides'] = [],
): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId,
    name: `Remote ${nodeId}`,
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [
      {
        id: 'sensor.read',
        kind: 'command',
        description: 'Read sensor',
        exposeToAgent: true,
        sideEffects: 'read',
      },
      ...extraProvides,
    ],
  }
}

function rawHttpRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest)
    })
    let data = ''
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8')
    })
    socket.on('end', () => resolve(data))
    socket.on('error', reject)
    socket.setTimeout(3000, () => {
      socket.destroy()
      resolve(data)
    })
  })
}

async function openAuthedWs(url: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

describe('@workbench/dsh-gateway P0 security hardening', () => {
  const servers: WsGatewayServer[] = []
  const buses: DeviceCapabilityBus[] = []

  afterEach(async () => {
    await Promise.all(servers.map((s) => s.stop()))
    await Promise.all(buses.map((b) => b.dispose()))
    servers.length = 0
    buses.length = 0
  })

  it('handles malformed/protocol-relative HTTP URLs and IPv6 host safely without crashing', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)
    const gw = new WsGatewayServer(bus, { host: '127.0.0.1', port: 0 })
    servers.push(gw)
    await gw.start()

    // Protocol-relative host smuggling attempt
    const smuggled = await rawHttpRequest(
      gw.port,
      'GET //evil.com/nodes HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    )
    expect(smuggled).toContain('400')
    expect(smuggled).toContain('INVALID_URL')

    // Upgrade request with protocol-relative URL
    const smuggledUpgrade = await rawHttpRequest(
      gw.port,
      'GET //evil.com/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    )
    expect(smuggledUpgrade).toContain('400')

    // Server remains healthy after malformed URLs
    const health = await fetch(`http://127.0.0.1:${gw.port}/health`)
    expect(health.status).toBe(200)

    // IPv6 host literal is properly bracketed in wsUrl
    const ipv6Gw = new WsGatewayServer(bus, { host: '::1', port: 0 })
    expect(ipv6Gw.wsUrl).toMatch(/^ws:\/\/\[::1\]:\d+\/ws$/)
  })

  it('enforces zero-tolerance invalid frame rejection before and after handshake', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)
    const gw = new WsGatewayServer(bus, { host: '127.0.0.1', port: 0 })
    servers.push(gw)
    await gw.start()

    // 1. Pre-handshake malformed JSON -> hello:ack INVALID_JSON + WS close 1007
    const ws1 = await openAuthedWs(gw.wsUrl, gw.authToken)
    const ws1Msgs: string[] = []
    ws1.on('message', (d) => ws1Msgs.push(d.toString('utf8')))
    const ws1Close = new Promise<{ code: number; reason: string }>((resolve) => {
      ws1.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
    })
    ws1.send('{not-json')
    const c1 = await ws1Close
    expect(c1.code).toBe(1007)
    expect(c1.reason).toContain('INVALID_JSON')
    expect(JSON.parse(ws1Msgs[0] ?? '{}')).toMatchObject({
      type: 'hello:ack',
      ok: false,
      error: { code: 'INVALID_JSON' },
    })

    // 2. Pre-handshake invalid WireFrame -> hello:ack INVALID_FRAME + WS close 1008
    const ws2 = await openAuthedWs(gw.wsUrl, gw.authToken)
    const ws2Msgs: string[] = []
    ws2.on('message', (d) => ws2Msgs.push(d.toString('utf8')))
    const ws2Close = new Promise<{ code: number; reason: string }>((resolve) => {
      ws2.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
    })
    ws2.send(JSON.stringify({ type: 'rpc:req' }))
    const c2 = await ws2Close
    expect(c2.code).toBe(1008)
    expect(c2.reason).toContain('INVALID_FRAME')
    expect(JSON.parse(ws2Msgs[0] ?? '{}')).toMatchObject({
      type: 'hello:ack',
      ok: false,
      error: { code: 'INVALID_FRAME' },
    })

    // 3. Post-handshake malformed JSON -> immediate WS close 1007
    const ws3 = await openAuthedWs(gw.wsUrl, gw.authToken)
    const ack3 = new Promise<void>((resolve) => {
      ws3.once('message', () => resolve())
    })
    ws3.send(JSON.stringify({ type: 'hello', manifest: makeRemoteManifest('ws-post-json') }))
    await ack3
    const ws3Close = new Promise<{ code: number; reason: string }>((resolve) => {
      ws3.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
    })
    ws3.send('corrupted{{{')
    const c3 = await ws3Close
    expect(c3.code).toBe(1007)
    expect(c3.reason).toContain('INVALID_JSON')

    // 4. Post-handshake invalid WireFrame -> immediate WS close 1008
    const ws4 = await openAuthedWs(gw.wsUrl, gw.authToken)
    const ack4 = new Promise<void>((resolve) => {
      ws4.once('message', () => resolve())
    })
    ws4.send(JSON.stringify({ type: 'hello', manifest: makeRemoteManifest('ws-post-frame') }))
    await ack4
    const ws4Close = new Promise<{ code: number; reason: string }>((resolve) => {
      ws4.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
    })
    ws4.send(JSON.stringify({ type: 'bogus:frame' }))
    const c4 = await ws4Close
    expect(c4.code).toBe(1008)
    expect(c4.reason).toContain('INVALID_FRAME')
  })

  it('enforces explicit rpc:req targetNodeId, declared command check, guard target visibility, and rpc:res sender check', async () => {
    const bus = new DeviceCapabilityBus({
      policy: {
        rules: [
          {
            nodeId: 'caller-node',
            allowActions: ['rpc:sensor.read', 'rpc:undeclared.cmd'],
          },
        ],
      },
    })
    buses.push(bus)

    const observedTargets: Array<string | undefined> = []
    bus.addGuard((req) => {
      if (req.principal.nodeId === 'caller-node') {
        observedTargets.push(req.targetNodeId)
      }
      return { kind: 'abstain' }
    })

    const [callerHost, callerPeer] = createMockTransportPair()
    const [targetHost, targetPeer] = createMockTransportPair()
    const [spoofHost, spoofPeer] = createMockTransportPair()

    const callerAttached = bus.attachTransport(callerHost, { expectedTrustTier: 'remote-node' })
    const targetAttached = bus.attachTransport(targetHost, { expectedTrustTier: 'remote-node' })
    const spoofAttached = bus.attachTransport(spoofHost, { expectedTrustTier: 'remote-node' })

    const callerResponses: WireFrame[] = []
    callerPeer.onFrame((f) => callerResponses.push(f))

    let capturedRpcId = ''
    targetPeer.onFrame((f) => {
      if (f.type === 'rpc:req') {
        capturedRpcId = f.id
        // Intentionally delay real response so spoof can race ahead
        setTimeout(() => {
          void targetPeer.send({ type: 'rpc:res', id: f.id, ok: true, data: { real: true } })
        }, 40)
      }
    })

    await callerPeer.send({ type: 'hello', manifest: makeRemoteManifest('caller-node') })
    await targetPeer.send({ type: 'hello', manifest: makeRemoteManifest('target-node') })
    await spoofPeer.send({ type: 'hello', manifest: makeRemoteManifest('spoof-node') })
    await Promise.all([callerAttached, targetAttached, spoofAttached])
    await new Promise((r) => setTimeout(r, 20))

    // 1. Missing targetNodeId -> INVALID_TARGET
    await callerPeer.send({ type: 'rpc:req', id: 'req-missing-target', method: 'sensor.read' })
    await new Promise((r) => setTimeout(r, 20))
    expect(callerResponses.find((f) => f.type === 'rpc:res' && f.id === 'req-missing-target')).toMatchObject({
      ok: false,
      error: { code: 'INVALID_TARGET' },
    })

    // 2. Undeclared command on target -> METHOD_NOT_FOUND, and guard saw exact targetNodeId
    await callerPeer.send({
      type: 'rpc:req',
      id: 'req-undeclared',
      targetNodeId: 'target-node',
      method: 'undeclared.cmd',
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(callerResponses.find((f) => f.type === 'rpc:res' && f.id === 'req-undeclared')).toMatchObject({
      ok: false,
      error: { code: 'METHOD_NOT_FOUND' },
    })
    expect(observedTargets).toContain('target-node')

    // 3. Forged rpc:res from spoof-node MUST NOT resolve pending RPC destined for target-node
    const invokePromise = bus.invoke('target-node', 'sensor.read', {})
    await new Promise((r) => setTimeout(r, 15))
    expect(capturedRpcId).not.toBe('')
    await spoofPeer.send({ type: 'rpc:res', id: capturedRpcId, ok: true, data: { spoofed: true } })
    const result = await invokePromise
    expect(result).toEqual({ real: true })
  })

  it('isolates DshToolBridge principal with strict zero-trust double allowlist', async () => {
    const bus = new DeviceCapabilityBus({
      policy: {
        rules: [
          {
            nodeId: 'local-sensor',
            allowActions: [],
            allowAgentTools: ['sensor.read'],
          },
        ],
      },
    })
    buses.push(bus)

    // Register local node with sensor.read (exposeToAgent: true)
    const [nodeHost, nodePeer] = createMockTransportPair()
    const attached = bus.attachTransport(nodeHost, { expectedTrustTier: 'remote-node' })
    nodePeer.onFrame((f) => {
      if (f.type === 'rpc:req' && f.method === 'sensor.read') {
        void nodePeer.send({ type: 'rpc:res', id: f.id, ok: true, data: { temp: 22 } })
      }
    })
    await nodePeer.send({ type: 'hello', manifest: makeRemoteManifest('local-sensor') })
    await attached

    const fakeRegistry = {
      tools: new Map<string, DshToolDefinition>(),
      register(def: DshToolDefinition) {
        this.tools.set(def.name, def)
        return () => {
          this.tools.delete(def.name)
        }
      },
    }

    // 1. Rejects owner-inproc principal in constructor
    expect(
      () => new DshToolBridge(bus, fakeRegistry, 'lazy', { nodeId: 'host', trustTier: 'owner-inproc' }),
    ).toThrow(/owner-inproc/)

    // 2. Without explicit dsh-agent allowActions, tool is hidden AND invoke is denied
    const bridge = new DshToolBridge(bus, fakeRegistry, 'lazy')
    bridge.start()

    const listTool = fakeRegistry.tools.get('device__list_capabilities')!
    const invokeTool = fakeRegistry.tools.get('device__invoke')!
    expect(await listTool.execute({})).toEqual([])
    await expect(
      invokeTool.execute({ nodeId: 'local-sensor', method: 'sensor.read' }),
    ).rejects.toThrow(/ACCESS_DENIED: no-allow/)

    // 3. With BOTH allowAgentTools AND dsh-agent allowActions, succeeds & guard observes isolated-proc agent principal
    const seenPrincipals: AccessPrincipal[] = []
    bus.addGuard((req) => {
      seenPrincipals.push(req.principal)
      return { kind: 'abstain' }
    })
    bus.setPolicy({
      rules: [
        {
          nodeId: 'local-sensor',
          allowActions: [],
          allowAgentTools: ['sensor.read'],
        },
        {
          nodeId: 'dsh-agent',
          allowActions: ['rpc:sensor.read'],
        },
      ],
    })

    expect(await listTool.execute({})).toHaveLength(1)
    const out = await invokeTool.execute({ nodeId: 'local-sensor', method: 'sensor.read' })
    expect(out).toEqual({ temp: 22 })
    expect(seenPrincipals).toEqual([DEFAULT_AGENT_PRINCIPAL])
    expect(DEFAULT_AGENT_PRINCIPAL.trustTier).toBe('isolated-proc')

    bridge.dispose()
  })
})
