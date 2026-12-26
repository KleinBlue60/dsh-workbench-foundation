import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DshWebServerLike } from '../src/index.js'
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
})
