import { afterEach, describe, expect, it } from 'vitest'
import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import {
  IrohClientTransport,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from '@workbench/transport-iroh'
import {
  DeviceCapabilityBus,
  DshToolBridge,
  IrohGatewayBridge,
  type DshToolDefinition,
} from '../src/index.js'

function createMockTransportPair(): [TransportChannel, TransportChannel] {
  const aFrames = new Set<(frame: WireFrame) => void>()
  const bFrames = new Set<(frame: WireFrame) => void>()
  const aClose = new Set<(reason?: string) => void>()
  const bClose = new Set<(reason?: string) => void>()

  const make = (
    myFrames: Set<(frame: WireFrame) => void>,
    peerFrames: Set<(frame: WireFrame) => void>,
    myClose: Set<(reason?: string) => void>,
    peerClose: Set<(reason?: string) => void>,
  ): TransportChannel => ({
    kind: 'mock',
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
    make(aFrames, bFrames, aClose, bClose),
    make(bFrames, aFrames, bClose, aClose),
  ]
}

function makeManifest(nodeId: string, label: string): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId,
    name: label,
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [
      { id: 'peer.ping', kind: 'command', description: 'Ping peer', exposeToAgent: true },
      { id: 'peer.status', kind: 'state', description: 'Peer status' },
      { id: 'topic.a', kind: 'event', description: 'Tenant A event topic' },
      { id: 'topic.b', kind: 'event', description: 'Tenant B event topic' },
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
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

describe('@workbench/dsh-gateway multi-tenant isolation & peerTenants', () => {
  const buses: DeviceCapabilityBus[] = []
  const bridges: IrohGatewayBridge[] = []
  const clients: IrohClientTransport[] = []

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()))
    await Promise.all(bridges.map((b) => b.stop()))
    await Promise.all(buses.map((b) => b.dispose()))
    clients.length = 0
    bridges.length = 0
    buses.length = 0
  })

  it('isolates identical nodeIds, RPCs, state broadcasts, events, and agent tools across tenants', async () => {
    const bus = new DeviceCapabilityBus({
      policy: {
        rules: [
          {
            nodeId: 'my-phone',
            tenantId: 'alice',
            allowActions: ['rpc:peer.ping', 'state:peer.status', 'event:ch-1', 'event:topic.a'],
            allowAgentTools: ['peer.ping'],
          },
          {
            nodeId: 'dsh-agent',
            tenantId: 'alice',
            allowActions: ['rpc:peer.ping'],
          },
          {
            nodeId: 'my-phone',
            tenantId: 'bob',
            allowActions: ['state:peer.status', 'event:ch-1', 'event:topic.b'],
            allowAgentTools: ['peer.ping'],
          },
        ],
      },
    })
    buses.push(bus)

    const [aliceHost, alicePeer] = createMockTransportPair()
    const [bobHost, bobPeer] = createMockTransportPair()

    const aliceReceived: WireFrame[] = []
    const bobReceived: WireFrame[] = []
    alicePeer.onFrame((f) => {
      aliceReceived.push(f)
      if (f.type === 'rpc:req') {
        void alicePeer.send({ type: 'rpc:res', id: f.id, ok: true, data: { owner: 'alice' } })
      }
    })
    bobPeer.onFrame((f) => {
      bobReceived.push(f)
      if (f.type === 'rpc:req') {
        void bobPeer.send({ type: 'rpc:res', id: f.id, ok: true, data: { owner: 'bob' } })
      }
    })

    const aliceAttach = bus.attachTransport(aliceHost, {
      expectedTrustTier: 'remote-node',
      tenantId: 'alice',
    })
    const bobAttach = bus.attachTransport(bobHost, {
      expectedTrustTier: 'remote-node',
      tenantId: 'bob',
    })

    await alicePeer.send({ type: 'hello', manifest: makeManifest('my-phone', 'Alice Phone') })
    await bobPeer.send({ type: 'hello', manifest: makeManifest('my-phone', 'Bob Phone') })
    await Promise.all([aliceAttach, bobAttach])

    // 1. Identical nodeIds coexist strictly scoped by tenantId
    expect(bus.listNodes('alice')).toHaveLength(1)
    expect(bus.listNodes('alice')[0]?.manifest.name).toBe('Alice Phone')
    expect(bus.listNodes('bob')).toHaveLength(1)
    expect(bus.listNodes('bob')[0]?.manifest.name).toBe('Bob Phone')

    // 2. Owner invokes each tenant's node independently
    expect(
      await bus.invoke('my-phone', 'peer.ping', {}, undefined, 5000, 'alice'),
    ).toEqual({ owner: 'alice' })
    expect(
      await bus.invoke('my-phone', 'peer.ping', {}, undefined, 5000, 'bob'),
    ).toEqual({ owner: 'bob' })

    // 3. Cross-tenant invoke is hard-denied by monotonic tenant isolation guard
    await expect(
      bus.invoke(
        'my-phone',
        'peer.ping',
        {},
        { nodeId: 'my-phone', trustTier: 'remote-node', tenantId: 'alice' },
        5000,
        'bob',
      ),
    ).rejects.toThrow(/ACCESS_DENIED: cross-tenant-forbidden/)

    // 4. State updates stay strictly within their tenant
    await alicePeer.send({ type: 'state:sub', nodeId: 'my-phone', key: 'peer.status' })
    await new Promise((r) => setTimeout(r, 20))
    await bobPeer.send({
      type: 'state:snapshot',
      nodeId: 'my-phone',
      key: 'peer.status',
      version: 1,
      data: { secret: 'bob-only' },
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(bus.getState('my-phone', 'peer.status', 'bob')?.data).toEqual({ secret: 'bob-only' })
    expect(bus.getState('my-phone', 'peer.status', 'alice')).toBeUndefined()
    expect(
      aliceReceived.some((f) => f.type === 'state:snapshot' && (f.data as { secret?: string })?.secret === 'bob-only'),
    ).toBe(false)

    // 5. Ordered event logs stay strictly within their tenant
    await bobPeer.send({
      type: 'event:pub',
      envelope: {
        channelId: 'ch-1',
        seq: 1,
        idempotencyKey: 'bob-evt-1',
        topic: 'topic.b',
        sourceNodeId: 'my-phone',
        ts: Date.now(),
        payload: { msg: 'bob-secret' },
      },
    })
    await new Promise((r) => setTimeout(r, 20))
    await alicePeer.send({ type: 'event:resume', channelId: 'ch-1', afterSeq: 0 })
    await new Promise((r) => setTimeout(r, 20))
    expect(aliceReceived.some((f) => f.type === 'event:pub')).toBe(false)
    expect(bus.getChannelEvents('ch-1', 0, 'bob')).toHaveLength(1)
    expect(bus.getChannelEvents('ch-1', 0, 'alice')).toHaveLength(0)

    // 6. DshToolBridge scoped to alice only sees & invokes alice's tool
    const tools = new Map<string, DshToolDefinition>()
    const toolBridge = new DshToolBridge(
      bus,
      {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
      'lazy',
      { nodeId: 'dsh-agent', trustTier: 'isolated-proc', tenantId: 'alice' },
    )
    toolBridge.start()
    const listed = (await tools.get('device__list_capabilities')!.execute({})) as Array<{
      nodeId: string
    }>
    expect(listed).toHaveLength(1)
    const invoked = await tools
      .get('device__invoke')!
      .execute({ nodeId: 'my-phone', method: 'peer.ping' })
    expect(invoked).toEqual({ owner: 'alice' })
    toolBridge.dispose()
  })

  it('enforces peerTenants, allowedNodeIds, and targeted revokePeer over real QUIC', async () => {
    const aliceKey = loadOrCreateSecretKeyHex()
    const aliceId = deriveEndpointIdFromSecretKeyHex(aliceKey)
    const bobKey = loadOrCreateSecretKeyHex()
    const bobId = deriveEndpointIdFromSecretKeyHex(bobKey)

    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    const bridge = new IrohGatewayBridge(bus, {
      enabled: true,
      relayMode: 'disabled',
      peerTenants: {
        [aliceId]: { tenantId: 'alice', allowedNodeIds: ['alice-phone'] },
        [bobId]: { tenantId: 'bob', allowedNodeIds: ['bob-phone'] },
      },
    })
    bridges.push(bridge)
    const status = await bridge.start()
    expect(status.ticket).toBeTruthy()

    // 1. Alice claiming bob-phone is rejected with NODE_ID_FORBIDDEN
    const badAlice = new IrohClientTransport({
      ticket: status.ticket!,
      secretKeyHex: aliceKey,
      relayMode: 'disabled',
    })
    clients.push(badAlice)
    const badFrames: WireFrame[] = []
    badAlice.onFrame((f) => badFrames.push(f))
    await badAlice.open()
    await badAlice.send({ type: 'hello', manifest: makeManifest('bob-phone', 'Spoofed') })
    const badAck = await waitFor(
      () => badFrames.find((f) => f.type === 'hello:ack'),
      5000,
      'NODE_ID_FORBIDDEN hello:ack',
    )
    expect(badAck).toMatchObject({ ok: false, error: { code: 'NODE_ID_FORBIDDEN' } })
    await badAlice.close()

    // 2. Valid Alice & Bob connect concurrently under isolated tenants
    const aliceClient = new IrohClientTransport({
      ticket: status.ticket!,
      secretKeyHex: aliceKey,
      relayMode: 'disabled',
    })
    const bobClient = new IrohClientTransport({
      ticket: status.ticket!,
      secretKeyHex: bobKey,
      relayMode: 'disabled',
    })
    clients.push(aliceClient, bobClient)

    const aliceFrames: WireFrame[] = []
    const bobFrames: WireFrame[] = []
    let aliceClosedReason = ''
    aliceClient.onFrame((f) => {
      aliceFrames.push(f)
      if (f.type === 'rpc:req') {
        void aliceClient.send({ type: 'rpc:res', id: f.id, ok: true, data: { who: 'alice' } })
      }
    })
    aliceClient.onClose((r) => {
      aliceClosedReason = r ?? ''
    })
    bobClient.onFrame((f) => {
      bobFrames.push(f)
      if (f.type === 'rpc:req') {
        void bobClient.send({ type: 'rpc:res', id: f.id, ok: true, data: { who: 'bob' } })
      }
    })

    await Promise.all([aliceClient.open(), bobClient.open()])
    await aliceClient.send({ type: 'hello', manifest: makeManifest('alice-phone', 'Alice Real') })
    await bobClient.send({ type: 'hello', manifest: makeManifest('bob-phone', 'Bob Real') })
    await waitFor(() => aliceFrames.find((f) => f.type === 'hello:ack' && f.ok), 5000, 'alice ack')
    await waitFor(() => bobFrames.find((f) => f.type === 'hello:ack' && f.ok), 5000, 'bob ack')

    expect(bus.listNodes('alice').map((n) => n.manifest.nodeId)).toEqual(['alice-phone'])
    expect(bus.listNodes('bob').map((n) => n.manifest.nodeId)).toEqual(['bob-phone'])

    // 3. Revoking Alice disconnects Alice ONLY; Bob stays online & responsive
    await bridge.revokePeer(aliceId)
    await waitFor(() => aliceClosedReason.length > 0, 5000, 'alice revoked close')
    expect(aliceClosedReason).toContain('PEER_REVOKED')

    const bobRes = await bus.invoke('bob-phone', 'peer.ping', {}, undefined, 5000, 'bob')
    expect(bobRes).toEqual({ who: 'bob' })

    // 4. allowPeer without binding fails closed when peerTenants is enabled
    const unknownId = deriveEndpointIdFromSecretKeyHex(loadOrCreateSecretKeyHex())
    await expect(bridge.allowPeer(unknownId)).rejects.toThrow(/PEER_TENANT_REQUIRED/)
  })
})
