import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type WireFrame,
} from '@workbench/protocol'
import {
  IrohClientTransport,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from '@workbench/transport-iroh'
import {
  DeviceCapabilityBus,
  IrohGatewayBridge,
  apply,
  type DshCordisContext,
  type DshWebServerLike,
} from '../src/index.js'
import { IrohPairingStore } from '../src/iroh-pairing-store.js'
import {
  registerIrohPairingRoutes,
  type IrohPairingController,
} from '../src/http-pairing-routes.js'

const PEER_A = 'a'.repeat(64)
const PEER_B = 'b'.repeat(64)

function makeMockReq(
  method: string,
  url: string,
  body?: Record<string, unknown>,
): IncomingMessage {
  const payload = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []
  const stream = Readable.from(payload) as unknown as IncomingMessage
  stream.method = method
  stream.url = url
  stream.headers = {}
  return stream
}

function makeMockRes() {
  let status = 0
  let headers: Record<string, string> = {}
  let rawBody = ''
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code
      headers = hdrs ?? {}
      return res
    },
    end(chunk?: string) {
      if (chunk) rawBody += chunk
    },
  }
  return {
    res: res as unknown as ServerResponse,
    getStatus: () => status,
    getHeaders: () => headers,
    getBody: () => JSON.parse(rawBody || '{}') as Record<string, unknown>,
  }
}

describe('@workbench/dsh-gateway iroh pairing store & Owner-only HTTP routes', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists approved peers and revocation tombstones atomically across restarts', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-pairing-persist-'))
    tempDirs.push(tmpHome)

    let clock = 1_700_000_000_000
    const store1 = new IrohPairingStore({ dshHome: tmpHome, now: () => clock })
    const approved = store1.approvePeer(PEER_A, {
      label: 'Xiaomi 13 Ultra',
      tenantId: 'owner',
      tunnelTargetPort: 3080,
    })
    expect(approved.endpointId).toBe(PEER_A)
    expect(existsSync(store1.peersFilePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(store1.peersFilePath).mode & 0o777).toBe(0o600)
    }

    // Restart: reload from disk -> peer persists
    const store2 = new IrohPairingStore({ dshHome: tmpHome, now: () => clock })
    expect(store2.isPeerAllowed(PEER_A)).toBe(true)
    expect(store2.getPeer(PEER_A)?.label).toBe('Xiaomi 13 Ultra')

    // Revoke peer -> persists tombstone & blocks silent re-approval across restart
    clock += 5_000
    const tombstone = store2.revokePeer(PEER_A, { reason: 'lost-phone' })
    expect(tombstone.reason).toBe('lost-phone')
    expect(store2.isPeerAllowed(PEER_A)).toBe(false)
    expect(store2.isPeerRevoked(PEER_A)).toBe(true)

    const store3 = new IrohPairingStore({ dshHome: tmpHome, now: () => clock })
    expect(store3.isPeerAllowed(PEER_A)).toBe(false)
    expect(store3.isPeerRevoked(PEER_A)).toBe(true)
    expect(store3.listRevocations()).toHaveLength(1)
    expect(() => store3.approvePeer(PEER_A)).toThrow(/PEER_REVOKED/)

    // Revoked peer cannot re-enter pending_pairings silently
    const session = store3.openPairingWindow({ ttlMs: 60_000 })
    const pendingRes = store3.recordPendingPairing(PEER_A, session.token)
    expect(pendingRes).toMatchObject({ ok: false, code: 'PEER_REVOKED' })
  })

  it('enforces 60s single-use pairing ticket: unlinks file on first read, blocks replay and expiry', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-pairing-ticket-'))
    tempDirs.push(tmpHome)

    let clock = 1_700_000_000_000
    const store = new IrohPairingStore({ dshHome: tmpHome, now: () => clock })

    // 1. Single-use ticket file is created and unlinked on first read/consume
    const session = store.openPairingWindow()
    expect(session.ttlMs).toBe(60_000)
    expect(existsSync(session.ticketFilePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(session.ticketFilePath).mode & 0o777).toBe(0o600)
    }

    // Wrong token does not authorize
    expect(store.recordPendingPairing(PEER_B, 'wrong-token')).toMatchObject({
      ok: false,
      code: 'INVALID_PAIRING_TOKEN',
    })

    // First valid submission succeeds and unlinks ticket file immediately
    const okRes = store.recordPendingPairing(PEER_B, session.token, 'Field Tablet')
    expect(okRes.ok).toBe(true)
    expect(existsSync(session.ticketFilePath)).toBe(false)
    expect(store.readTicketFileOnce()).toBeNull()
    expect(store.listPendingPairings()).toHaveLength(1)

    // Replaying the same token returns TICKET_REPLAYED
    const replayRes = store.recordPendingPairing(PEER_A, session.token)
    expect(replayRes).toMatchObject({ ok: false, code: 'TICKET_REPLAYED' })

    // 2. Expired ticket (> 60s) unlinks file and returns TICKET_EXPIRED
    const s2 = store.openPairingWindow({ ttlMs: 60_000 })
    expect(existsSync(s2.ticketFilePath)).toBe(true)
    clock += 60_001
    const expRes = store.consumePairingTicket(s2.token)
    expect(expRes).toMatchObject({ ok: false, code: 'TICKET_EXPIRED' })
    expect(existsSync(s2.ticketFilePath)).toBe(false)
  })

  it('registers Owner-only HTTP routes for pairing open, pending list, approval, and revocation', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-pairing-http-'))
    tempDirs.push(tmpHome)

    const store = new IrohPairingStore({ dshHome: tmpHome })
    const allowedCalls: string[] = []
    const revokedCalls: string[] = []
    let openedToken = ''

    const controller: IrohPairingController = {
      async allowPeer(id) {
        allowedCalls.push(id)
      },
      async revokePeer(id) {
        revokedCalls.push(id)
      },
      async openPairingWindow(token) {
        openedToken = token
        return 'encoded-pair-ticket-v1'
      },
      getStatus() {
        return { endpointId: '0'.repeat(64) }
      },
    }

    const routes = new Map<
      string,
      {
        auth?: string
        handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
      }
    >()
    const webServer: DshWebServerLike = {
      register(opts) {
        routes.set(opts.path, { auth: opts.auth, handler: opts.handler })
        return () => routes.delete(opts.path)
      },
    }

    const dispose = registerIrohPairingRoutes({
      webServer,
      store,
      irohController: controller,
    })

    const peersRoute = routes.get('/api/workbench-gateway/iroh/peers')!
    const openRoute = routes.get('/api/workbench-gateway/iroh/pairing/open')!
    const approveRoute = routes.get('/api/workbench-gateway/iroh/peers/approve')!
    const revokeRoute = routes.get('/api/workbench-gateway/iroh/peers/revoke')!

    expect(peersRoute.auth).toBe('required')
    expect(openRoute.auth).toBe('required')
    expect(approveRoute.auth).toBe('required')
    expect(revokeRoute.auth).toBe('required')

    const ownerPeer = { principal: { kind: 'owner' } }
    const viewerPeer = { principal: { kind: 'share-viewer' } }

    // 1. Fail-closed auth checks: ?token= -> 400; non-owner / null / {} -> 403
    for (const [path, route] of routes.entries()) {
      const qRes = makeMockRes()
      await route.handler(makeMockReq('POST', `${path}?token=abc`), qRes.res, ownerPeer)
      expect(qRes.getStatus()).toBe(400)
      expect(qRes.getBody().code).toBe('TOKEN_IN_QUERY_FORBIDDEN')

      for (const badPeer of [viewerPeer, null, {}]) {
        const denyRes = makeMockRes()
        await route.handler(makeMockReq('POST', path), denyRes.res, badPeer)
        expect(denyRes.getStatus()).toBe(403)
        expect(denyRes.getBody().code).toBe('FORBIDDEN_NON_OWNER')
      }
    }

    // 2. Owner opens 60s pairing window
    const openRes = makeMockRes()
    await openRoute.handler(
      makeMockReq('POST', '/api/workbench-gateway/iroh/pairing/open', { ttlMs: 60_000 }),
      openRes.res,
      ownerPeer,
    )
    expect(openRes.getStatus()).toBe(200)
    expect(openRes.getHeaders()['Cache-Control']).toBe('no-store')
    const openBody = openRes.getBody()
    expect(openBody.alpn).toBe('workbench/pair/v1')
    expect(openBody.pairingTicket).toBe('encoded-pair-ticket-v1')
    expect(openBody.token).toBe(openedToken)

    // Device submits pairing proof -> appears in GET /peers pendingPairings
    const pendingRec = store.recordPendingPairing(PEER_B, String(openBody.token), 'Phone-1')
    expect(pendingRec.ok).toBe(true)

    const list1 = makeMockRes()
    await peersRoute.handler(
      makeMockReq('GET', '/api/workbench-gateway/iroh/peers'),
      list1.res,
      ownerPeer,
    )
    expect(list1.getStatus()).toBe(200)
    expect((list1.getBody().pendingPairings as unknown[]).length).toBe(1)

    // 3. Owner approves peer -> calls irohController.allowPeer and persists
    const approveRes = makeMockRes()
    await approveRoute.handler(
      makeMockReq('POST', '/api/workbench-gateway/iroh/peers/approve', {
        endpointId: PEER_B,
        label: 'Phone-1',
      }),
      approveRes.res,
      ownerPeer,
    )
    expect(approveRes.getStatus()).toBe(200)
    expect(allowedCalls).toEqual([PEER_B])
    expect(store.isPeerAllowed(PEER_B)).toBe(true)

    // 4. Owner revokes peer -> persists tombstone & calls irohController.revokePeer
    const revokeRes = makeMockRes()
    await revokeRoute.handler(
      makeMockReq('POST', '/api/workbench-gateway/iroh/peers/revoke', {
        endpointId: PEER_B,
        reason: 'compromised',
      }),
      revokeRes.res,
      ownerPeer,
    )
    expect(revokeRes.getStatus()).toBe(200)
    expect(revokedCalls).toEqual([PEER_B])
    expect(store.isPeerRevoked(PEER_B)).toBe(true)

    // Re-approval without explicit override is rejected with 403 PEER_REVOKED
    const blockedApprove = makeMockRes()
    await approveRoute.handler(
      makeMockReq('POST', '/api/workbench-gateway/iroh/peers/approve', {
        endpointId: PEER_B,
      }),
      blockedApprove.res,
      ownerPeer,
    )
    expect(blockedApprove.getStatus()).toBe(403)
    expect(blockedApprove.getBody().code).toBe('PEER_REVOKED')

    dispose()
    expect(routes.size).toBe(0)
  })

  it('wires real IrohGatewayBridge + IrohPairingStore + routes: opens real pairing window, rolls back on store error, hydrates on restart, and enforces tombstones against static config', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-pairing-real-iroh-'))
    tempDirs.push(tmpHome)

    const approvedPeerKey = loadOrCreateSecretKeyHex()
    const approvedPeerId = deriveEndpointIdFromSecretKeyHex(approvedPeerKey)
    const staticRevokedKey = loadOrCreateSecretKeyHex()
    const staticRevokedId = deriveEndpointIdFromSecretKeyHex(staticRevokedKey)
    const rollbackPeerId = 'c'.repeat(64)

    const makeManifest = (nodeId: string): NodeManifest => ({
      protocolVersion: PROTOCOL_VERSION,
      nodeId,
      name: `Paired ${nodeId}`,
      version: '0.2.0',
      trustTier: 'remote-node',
      provides: [{ id: 'peer.ping', kind: 'command', description: 'Ping', exposeToAgent: true }],
    })

    const bus1 = new DeviceCapabilityBus()
    const store1 = new IrohPairingStore({ dshHome: tmpHome })
    const bridge1 = new IrohGatewayBridge(
      bus1,
      {
        enabled: true,
        relayMode: 'disabled',
        allowedPeerIds: [staticRevokedId],
      },
      undefined,
      store1,
    )

    const routes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
    >()
    const webServer: DshWebServerLike = {
      register(opts) {
        routes.set(opts.path, opts.handler)
        return () => routes.delete(opts.path)
      },
    }
    const disposeRoutes = registerIrohPairingRoutes({
      webServer,
      store: store1,
      irohController: bridge1,
    })

    const ownerPeer = { principal: { kind: 'owner' } }
    let bus2: DeviceCapabilityBus | undefined
    let bridge2: IrohGatewayBridge | undefined
    let client1: IrohClientTransport | undefined
    let client2: IrohClientTransport | undefined
    let clientRevoked: IrohClientTransport | undefined
    const applyCleanups: Array<() => void> = []

    try {
      const status1 = await bridge1.start()
      expect(status1.endpointId).toBeTruthy()
      expect(status1.ticket).toBeTruthy()
      expect(await bridge1.listAllowedPeers()).toContain(staticRevokedId)

      // 1. POST /iroh/pairing/open delegates to real IrohGatewayBridge -> non-null pairingTicket
      const openRes = makeMockRes()
      await routes.get('/api/workbench-gateway/iroh/pairing/open')!(
        makeMockReq('POST', '/api/workbench-gateway/iroh/pairing/open', { ttlMs: 30_000 }),
        openRes.res,
        ownerPeer,
      )
      expect(openRes.getStatus()).toBe(200)
      const openBody = openRes.getBody()
      expect(typeof openBody.pairingTicket).toBe('string')
      expect((openBody.pairingTicket as string).length).toBeGreaterThan(0)

      // GET /iroh/peers queries live bridge.listPendingPairings cleanly
      const listRes = makeMockRes()
      await routes.get('/api/workbench-gateway/iroh/peers')!(
        makeMockReq('GET', '/api/workbench-gateway/iroh/peers'),
        listRes.res,
        ownerPeer,
      )
      expect(listRes.getStatus()).toBe(200)
      expect(listRes.getBody().endpointId).toBe(status1.endpointId)
      await bridge1.closePairingWindow()

      // 2. Invalid input rejected BEFORE allowPeer (never pollutes live endpoint allowlist)
      const badPortRes = makeMockRes()
      await routes.get('/api/workbench-gateway/iroh/peers/approve')!(
        makeMockReq('POST', '/api/workbench-gateway/iroh/peers/approve', {
          endpointId: rollbackPeerId,
          tunnelTargetPort: 70_000,
        }),
        badPortRes.res,
        ownerPeer,
      )
      expect(badPortRes.getStatus()).toBe(400)
      expect(badPortRes.getBody().code).toBe('INVALID_TUNNEL_PORT')
      expect(await bridge1.listAllowedPeers()).not.toContain(rollbackPeerId)

      // 3. If store.approvePeer throws after allowPeer, route rolls back via bridge.revokePeer
      const origApprove = store1.approvePeer.bind(store1)
      store1.approvePeer = () => {
        throw new Error('DISK_FULL_SIMULATED')
      }
      const failStoreRes = makeMockRes()
      await routes.get('/api/workbench-gateway/iroh/peers/approve')!(
        makeMockReq('POST', '/api/workbench-gateway/iroh/peers/approve', {
          endpointId: rollbackPeerId,
          label: 'Should Rollback',
        }),
        failStoreRes.res,
        ownerPeer,
      )
      store1.approvePeer = origApprove
      expect(failStoreRes.getStatus()).toBe(400)
      expect(failStoreRes.getBody().code).toBe('APPROVE_FAILED')
      expect(await bridge1.listAllowedPeers()).not.toContain(rollbackPeerId)

      // 4. Approve real peer via HTTP route -> live allowlist updated + real QUIC handshake succeeds
      const approveRes = makeMockRes()
      await routes.get('/api/workbench-gateway/iroh/peers/approve')!(
        makeMockReq('POST', '/api/workbench-gateway/iroh/peers/approve', {
          endpointId: approvedPeerId,
          label: 'Paired Phone',
        }),
        approveRes.res,
        ownerPeer,
      )
      expect(approveRes.getStatus()).toBe(200)
      expect(await bridge1.listAllowedPeers()).toContain(approvedPeerId)

      client1 = new IrohClientTransport({
        ticket: status1.ticket!,
        secretKeyHex: approvedPeerKey,
        relayMode: 'disabled',
      })
      const ack1 = new Promise<WireFrame>((resolveAck) => {
        client1!.onFrame((f) => {
          if (f.type === 'hello:ack') resolveAck(f)
        })
      })
      await client1.open()
      await client1.send({ type: 'hello', manifest: makeManifest('paired-node-1') })
      expect(await ack1).toMatchObject({ type: 'hello:ack', ok: true })
      await client1.close()
      client1 = undefined

      // 5. Revoke statically configured peer -> tombstone persisted
      const revokeRes = makeMockRes()
      await routes.get('/api/workbench-gateway/iroh/peers/revoke')!(
        makeMockReq('POST', '/api/workbench-gateway/iroh/peers/revoke', {
          endpointId: staticRevokedId,
          reason: 'static-peer-compromised',
        }),
        revokeRes.res,
        ownerPeer,
      )
      expect(revokeRes.getStatus()).toBe(200)

      disposeRoutes()
      await bridge1.stop()
      await bus1.dispose()

      // 6. Restart: new IrohGatewayBridge + reloaded IrohPairingStore with SAME static allowedPeerIds
      bus2 = new DeviceCapabilityBus()
      const store2 = new IrohPairingStore({ dshHome: tmpHome })
      bridge2 = new IrohGatewayBridge(
        bus2,
        {
          enabled: true,
          relayMode: 'disabled',
          allowedPeerIds: [staticRevokedId],
        },
        undefined,
        store2,
      )
      const status2 = await bridge2.start()
      const allowedAfterRestart = await bridge2.listAllowedPeers()
      expect(allowedAfterRestart).toContain(approvedPeerId)
      expect(allowedAfterRestart).not.toContain(staticRevokedId)

      // Approved peer still connects over real QUIC after restart
      client2 = new IrohClientTransport({
        ticket: status2.ticket!,
        secretKeyHex: approvedPeerKey,
        relayMode: 'disabled',
      })
      const ack2 = new Promise<WireFrame>((resolveAck) => {
        client2!.onFrame((f) => {
          if (f.type === 'hello:ack') resolveAck(f)
        })
      })
      await client2.open()
      await client2.send({ type: 'hello', manifest: makeManifest('paired-node-restarted') })
      expect(await ack2).toMatchObject({ type: 'hello:ack', ok: true })
      await client2.close()
      client2 = undefined

      // Static peer blocked by revocation tombstone is rejected over real QUIC with PEER_NOT_ALLOWED
      clientRevoked = new IrohClientTransport({
        ticket: status2.ticket!,
        secretKeyHex: staticRevokedKey,
        relayMode: 'disabled',
      })
      const revokedClosedReason = new Promise<string>((resolveClose) => {
        clientRevoked!.onClose((reason) => resolveClose(reason ?? ''))
      })
      try {
        await clientRevoked.open()
        const reason = await Promise.race([
          revokedClosedReason,
          new Promise<string>((_, rejectTimeout) =>
            setTimeout(() => rejectTimeout(new Error('Expected revoked peer to close')), 5000),
          ),
        ])
        expect(reason).toContain('PEER_NOT_ALLOWED')
      } catch (err) {
        expect(String(err)).toMatch(/PEER_NOT_ALLOWED|closed/i)
      }
      await clientRevoked.close()
      clientRevoked = undefined

      await bridge2.stop()
      bridge2 = undefined
      await bus2.dispose()
      bus2 = undefined

      // 7. Full plugin apply() instantiates shared IrohPairingStore alongside IrohGatewayBridge & hydrates across restart
      const pluginRoutes = new Map<
        string,
        (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
      >()
      const pluginCtx: DshCordisContext = {
        effect(factory) {
          applyCleanups.push(factory())
        },
        inject(deps, cb) {
          if (deps.includes('webServer')) {
            cb({
              inject: pluginCtx.inject,
              effect: pluginCtx.effect,
              webServer: {
                register(opts) {
                  pluginRoutes.set(opts.path, opts.handler)
                  return () => pluginRoutes.delete(opts.path)
                },
              },
            })
          }
        },
      }
      apply(pluginCtx, {
        wsEnabled: false,
        irohPairingDshHome: tmpHome,
        iroh: {
          enabled: true,
          relayMode: 'disabled',
          allowedPeerIds: [staticRevokedId],
        },
      })

      const deadline = Date.now() + 8000
      let pluginEndpointId: string | null = null
      while (Date.now() < deadline && !pluginEndpointId) {
        const pr = makeMockRes()
        await pluginRoutes.get('/api/workbench-gateway/iroh/peers')!(
          makeMockReq('GET', '/api/workbench-gateway/iroh/peers'),
          pr.res,
          ownerPeer,
        )
        const body = pr.getBody()
        if (typeof body.endpointId === 'string' && body.endpointId.length > 0) {
          pluginEndpointId = body.endpointId
          expect((body.peers as Array<{ endpointId: string }>).map((p) => p.endpointId)).toContain(
            approvedPeerId,
          )
          expect(
            (body.revocations as Array<{ endpointId: string }>).map((r) => r.endpointId),
          ).toContain(staticRevokedId)
          break
        }
        await new Promise((r) => setTimeout(r, 30))
      }
      expect(pluginEndpointId).toBeTruthy()

      const pluginOpenRes = makeMockRes()
      await pluginRoutes.get('/api/workbench-gateway/iroh/pairing/open')!(
        makeMockReq('POST', '/api/workbench-gateway/iroh/pairing/open', { ttlMs: 30_000 }),
        pluginOpenRes.res,
        ownerPeer,
      )
      expect(pluginOpenRes.getStatus()).toBe(200)
      expect(typeof pluginOpenRes.getBody().pairingTicket).toBe('string')
      expect((pluginOpenRes.getBody().pairingTicket as string).length).toBeGreaterThan(0)
    } finally {
      for (const fn of applyCleanups.splice(0)) fn()
      await client1?.close().catch(() => {})
      await client2?.close().catch(() => {})
      await clientRevoked?.close().catch(() => {})
      await bridge1.stop().catch(() => {})
      await bridge2?.stop().catch(() => {})
      await bus1.dispose().catch(() => {})
      await bus2?.dispose().catch(() => {})
    }
  })
})
