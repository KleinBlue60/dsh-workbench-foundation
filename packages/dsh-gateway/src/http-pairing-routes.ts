import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  admitOwnerRequest,
  type DshConnectionLike,
  type DshWebServerLike,
} from './index.js'
import {
  normalizePairingEndpointId,
  type IrohPairingStore,
  type PendingPairingEntry,
} from './iroh-pairing-store.js'

const MAX_JSON_BODY_BYTES = 16 * 1024
const PAIRING_ALPN = 'workbench/pair/v1'

export interface IrohPairingController {
  allowPeer(
    endpointId: string,
    binding?: {
      tenantId: string
      allowedNodeIds?: string[]
      tunnelTargetPort?: number
    },
  ): Promise<void>
  revokePeer(endpointId: string): Promise<void>
  openPairingWindow?(token: string, ttlMs: number): Promise<string>
  closePairingWindow?(): Promise<void> | void
  listPendingPairings?():
    | Promise<Array<{ endpointId: string; label?: string; receivedAtMs: number }>>
    | Array<{ endpointId: string; label?: string; receivedAtMs: number }>
  getStatus?(): { endpointId?: string; ticket?: string; tunnelTicket?: string }
}

export interface RegisterIrohPairingRoutesOptions {
  webServer: DshWebServerLike
  connection?: DshConnectionLike | (() => DshConnectionLike | undefined)
  store: IrohPairingStore
  irohController?: IrohPairingController
  /** Optional override; defaults to `admitOwnerRequest`. */
  admitOwner?: (
    connection: DshConnectionLike | undefined,
    req: IncomingMessage,
    res: ServerResponse,
    preVerifiedPeer?: unknown,
  ) => Promise<boolean>
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; code: string; message: string }> {
  if ((req as { readableEnded?: boolean }).readableEnded || typeof (req as { on?: unknown }).on !== 'function') {
    return { ok: true, data: {} }
  }
  const chunks: Buffer[] = []
  let total = 0
  return new Promise((resolve) => {
    let settled = false
    const finish = (
      val:
        | { ok: true; data: Record<string, unknown> }
        | { ok: false; status: number; code: string; message: string },
    ) => {
      if (settled) return
      settled = true
      resolve(val)
    }

    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > MAX_JSON_BODY_BYTES) {
        finish({
          ok: false,
          status: 413,
          code: 'BODY_TOO_LARGE',
          message: `Request body exceeds ${MAX_JSON_BODY_BYTES} bytes`,
        })
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        finish({ ok: true, data: {} })
        return
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({
            ok: false,
            status: 400,
            code: 'INVALID_BODY',
            message: 'JSON body must be an object',
          })
          return
        }
        finish({ ok: true, data: parsed as Record<string, unknown> })
      } catch {
        finish({
          ok: false,
          status: 400,
          code: 'INVALID_JSON',
          message: 'Malformed JSON body',
        })
      }
    })
    req.on('error', () => {
      finish({
        ok: false,
        status: 400,
        code: 'READ_ERROR',
        message: 'Failed to read request body',
      })
    })
  })
}

function resolveConn(
  connection: DshConnectionLike | (() => DshConnectionLike | undefined) | undefined,
): DshConnectionLike | undefined {
  return typeof connection === 'function' ? connection() : connection
}

/**
 * Registers Owner-only iroh peer pairing, approval, and revocation HTTP endpoints:
 * - `GET  /api/workbench-gateway/iroh/peers`
 * - `POST /api/workbench-gateway/iroh/pairing/open`
 * - `POST /api/workbench-gateway/iroh/peers/approve`
 * - `POST /api/workbench-gateway/iroh/peers/revoke`
 */
export function registerIrohPairingRoutes(
  options: RegisterIrohPairingRoutesOptions,
): () => void {
  const { webServer, store, irohController } = options
  const admit = options.admitOwner ?? admitOwnerRequest

  const disposePeers = webServer.register({
    kind: 'exact',
    path: '/api/workbench-gateway/iroh/peers',
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!(await admit(resolveConn(options.connection), req, res, peer))) return
      if (req.method && req.method.toUpperCase() !== 'GET') {
        writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Expected GET' })
        return
      }

      const pendingMap = new Map<string, PendingPairingEntry>()
      for (const item of store.listPendingPairings()) {
        pendingMap.set(item.endpointId, item)
      }
      if (irohController?.listPendingPairings) {
        const livePending = await irohController.listPendingPairings()
        for (const item of livePending) {
          const norm = item.endpointId.trim().toLowerCase()
          if (!store.isPeerRevoked(norm) && !pendingMap.has(norm)) {
            pendingMap.set(norm, {
              endpointId: norm,
              label: item.label,
              receivedAtMs: item.receivedAtMs,
              ticketId: 'live-alpn',
            })
          }
        }
      }

      const status = irohController?.getStatus?.()
      writeJson(res, 200, {
        ok: true,
        endpointId: status?.endpointId ?? null,
        pairingWindowOpen: store.isPairingWindowOpen(),
        peers: store.listPeers(),
        pendingPairings: Array.from(pendingMap.values()),
        revocations: store.listRevocations(),
      })
    },
  })

  const disposeOpen = webServer.register({
    kind: 'exact',
    path: '/api/workbench-gateway/iroh/pairing/open',
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!(await admit(resolveConn(options.connection), req, res, peer))) return
      if (req.method && req.method.toUpperCase() !== 'POST') {
        writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Expected POST' })
        return
      }

      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.message })
        return
      }
      const ttlMs =
        typeof parsed.data.ttlMs === 'number' && Number.isFinite(parsed.data.ttlMs)
          ? parsed.data.ttlMs
          : undefined

      const session = store.openPairingWindow({ ttlMs })
      let pairingTicket: string | undefined
      if (irohController?.openPairingWindow) {
        try {
          pairingTicket = await irohController.openPairingWindow(session.token, session.ttlMs)
        } catch (err) {
          store.closePairingWindow()
          writeJson(res, 503, {
            ok: false,
            code: 'IROH_UNAVAILABLE',
            error: err instanceof Error ? err.message : String(err),
          })
          return
        }
      }

      writeJson(res, 200, {
        ok: true,
        alpn: PAIRING_ALPN,
        ticketId: session.ticketId,
        token: session.token,
        pairingTicket: pairingTicket ?? null,
        createdAtMs: session.createdAtMs,
        expiresAtMs: session.expiresAtMs,
        ttlMs: session.ttlMs,
      })
    },
  })

  const disposeApprove = webServer.register({
    kind: 'exact',
    path: '/api/workbench-gateway/iroh/peers/approve',
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!(await admit(resolveConn(options.connection), req, res, peer))) return
      if (req.method && req.method.toUpperCase() !== 'POST') {
        writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Expected POST' })
        return
      }

      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.message })
        return
      }
      const rawId = typeof parsed.data.endpointId === 'string' ? parsed.data.endpointId : ''
      let normId: string
      try {
        normId = normalizePairingEndpointId(rawId)
      } catch (err) {
        writeJson(res, 400, {
          ok: false,
          code: 'INVALID_ENDPOINT_ID',
          error: err instanceof Error ? err.message : String(err),
        })
        return
      }

      const allowReapproveRevoked = parsed.data.allowReapproveRevoked === true
      if (store.isPeerRevoked(normId) && !allowReapproveRevoked) {
        writeJson(res, 403, {
          ok: false,
          code: 'PEER_REVOKED',
          error: 'Peer is blocked by a persisted revocation tombstone',
        })
        return
      }

      if (parsed.data.label !== undefined && typeof parsed.data.label !== 'string') {
        writeJson(res, 400, {
          ok: false,
          code: 'INVALID_LABEL',
          error: 'label must be a string',
        })
        return
      }
      const label = parsed.data.label

      if (
        parsed.data.tenantId !== undefined &&
        (typeof parsed.data.tenantId !== 'string' || parsed.data.tenantId.trim().length === 0)
      ) {
        writeJson(res, 400, {
          ok: false,
          code: 'INVALID_TENANT_ID',
          error: 'tenantId must be a non-empty string',
        })
        return
      }
      const tenantId =
        typeof parsed.data.tenantId === 'string' ? parsed.data.tenantId.trim() : undefined

      if (
        parsed.data.allowedNodeIds !== undefined &&
        (!Array.isArray(parsed.data.allowedNodeIds) ||
          !parsed.data.allowedNodeIds.every((x) => typeof x === 'string' && x.trim().length > 0))
      ) {
        writeJson(res, 400, {
          ok: false,
          code: 'INVALID_ALLOWED_NODE_IDS',
          error: 'allowedNodeIds must be an array of non-empty strings',
        })
        return
      }
      const allowedNodeIds = Array.isArray(parsed.data.allowedNodeIds)
        ? (parsed.data.allowedNodeIds as string[]).map((x) => x.trim())
        : undefined

      if (
        parsed.data.tunnelTargetPort !== undefined &&
        (typeof parsed.data.tunnelTargetPort !== 'number' ||
          !Number.isInteger(parsed.data.tunnelTargetPort) ||
          parsed.data.tunnelTargetPort < 1 ||
          parsed.data.tunnelTargetPort > 65535)
      ) {
        writeJson(res, 400, {
          ok: false,
          code: 'INVALID_TUNNEL_PORT',
          error: `tunnelTargetPort must be an integer in 1..65535, got ${String(parsed.data.tunnelTargetPort)}`,
        })
        return
      }
      const tunnelTargetPort =
        typeof parsed.data.tunnelTargetPort === 'number' ? parsed.data.tunnelTargetPort : undefined

      let allowedOnController = false
      if (irohController) {
        try {
          await irohController.allowPeer(
            normId,
            tenantId ? { tenantId, allowedNodeIds, tunnelTargetPort } : undefined,
          )
          allowedOnController = true
        } catch (err) {
          writeJson(res, 502, {
            ok: false,
            code: 'IROH_ALLOW_FAILED',
            error: err instanceof Error ? err.message : String(err),
          })
          return
        }
      }

      try {
        const record = store.approvePeer(normId, {
          label,
          tenantId,
          allowedNodeIds,
          tunnelTargetPort,
          allowReapproveRevoked,
        })
        writeJson(res, 200, { ok: true, peer: record })
      } catch (err) {
        if (allowedOnController && irohController) {
          await irohController.revokePeer(normId).catch(() => {})
        }
        writeJson(res, 400, {
          ok: false,
          code: 'APPROVE_FAILED',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  })

  const disposeRevoke = webServer.register({
    kind: 'exact',
    path: '/api/workbench-gateway/iroh/peers/revoke',
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!(await admit(resolveConn(options.connection), req, res, peer))) return
      if (req.method && req.method.toUpperCase() !== 'POST') {
        writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Expected POST' })
        return
      }

      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.message })
        return
      }
      const rawId = typeof parsed.data.endpointId === 'string' ? parsed.data.endpointId : ''
      let normId: string
      try {
        normId = normalizePairingEndpointId(rawId)
      } catch (err) {
        writeJson(res, 400, {
          ok: false,
          code: 'INVALID_ENDPOINT_ID',
          error: err instanceof Error ? err.message : String(err),
        })
        return
      }
      const reason = typeof parsed.data.reason === 'string' ? parsed.data.reason : undefined

      // Persist tombstone fail-closed BEFORE invoking live peer disconnect
      const revocation = store.revokePeer(normId, { reason })
      if (irohController) {
        await irohController.revokePeer(normId).catch(() => {})
      }
      writeJson(res, 200, { ok: true, revocation })
    },
  })

  return () => {
    disposePeers()
    disposeOpen()
    disposeApprove()
    disposeRevoke()
  }
}
