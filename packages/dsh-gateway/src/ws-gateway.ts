import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  DEFAULT_TENANT_ID,
  PROTOCOL_VERSION,
  normalizeTenantId,
  validateWireFrame,
  type TransportChannel,
  type TransportSendOptions,
  type WireFrame,
} from '@workbench/protocol'
import type { DeviceCapabilityBus } from './bus.js'

export const WORKBENCH_WS_SUBPROTOCOL = 'workbench.v2' as const

export interface WsNodeTokenEntry {
  token: string
  tenantId?: string
  allowedNodeIds?: readonly string[]
}

export interface WsGatewayServerOptions {
  host?: string
  port?: number
  /** Legacy shared token (used for admin and default-tenant WS nodes when nodeTokens is omitted). */
  authToken?: string
  /** Admin token strictly required for HTTP management endpoints (/nodes). */
  adminToken?: string
  /** Tenant-scoped node tokens for WebSocket /ws connections. */
  nodeTokens?: Record<string, string> | readonly WsNodeTokenEntry[]
  allowedOrigins?: string[]
  allowedHosts?: string[]
  maxPayloadBytes?: number
  handshakeTimeoutMs?: number
}

interface NormalizedNodeToken {
  token: string
  tenantId: string
  allowedNodeIds?: readonly string[]
}

const DEFAULT_MAX_PAYLOAD = 4 * 1024 * 1024
const MAX_CLOSE_REASON_BYTES = 120
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function formatUrlHost(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`
  }
  return host
}

function stripIpv6Brackets(host: string): string {
  const lower = host.trim().toLowerCase()
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
}

function parseHostHeader(rawHost: string): { hostname: string; port?: number } | null {
  const trimmed = rawHost.trim()
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx <= 1) return null
    const hostname = trimmed.slice(1, closeIdx).toLowerCase()
    const rest = trimmed.slice(closeIdx + 1)
    if (!rest) return { hostname }
    if (!rest.startsWith(':')) return null
    const portStr = rest.slice(1)
    if (!/^\d{1,5}$/.test(portStr)) return null
    const port = Number.parseInt(portStr, 10)
    if (port < 1 || port > 65535) return null
    return { hostname, port }
  }

  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx !== -1 && trimmed.indexOf(':') === colonIdx) {
    const hostname = trimmed.slice(0, colonIdx).toLowerCase()
    const portStr = trimmed.slice(colonIdx + 1)
    if (!hostname || !/^\d{1,5}$/.test(portStr)) return null
    const port = Number.parseInt(portStr, 10)
    if (port < 1 || port > 65535) return null
    return { hostname, port }
  }

  if (trimmed.includes(':')) return null
  return { hostname: trimmed.toLowerCase() }
}

function isAllowedHostHeader(
  rawHost: string | undefined,
  boundHost: string,
  actualPort: number,
  extraAllowedHosts: readonly string[],
): { ok: true } | { ok: false; missing: boolean } {
  if (typeof rawHost !== 'string' || rawHost.trim().length === 0) {
    return { ok: false, missing: true }
  }
  const parsed = parseHostHeader(rawHost)
  if (!parsed) {
    return { ok: false, missing: false }
  }
  if (parsed.port !== undefined && actualPort > 0 && parsed.port !== actualPort) {
    return { ok: false, missing: false }
  }

  const normBound = stripIpv6Brackets(boundHost)
  if (parsed.hostname === normBound) return { ok: true }
  if (LOOPBACK_HOSTS.has(normBound) && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return { ok: true }
  }
  for (const allowed of extraAllowedHosts) {
    if (parsed.hostname === stripIpv6Brackets(allowed)) {
      return { ok: true }
    }
  }
  return { ok: false, missing: false }
}

function parseRequestUrl(rawUrl: string | undefined, host: string, port: number): URL | null {
  const pathPart = rawUrl && rawUrl.length > 0 ? rawUrl : '/'
  if (!pathPart.startsWith('/') || pathPart.startsWith('//')) {
    return null
  }
  const baseOrigin = `http://${formatUrlHost(host)}:${port || 80}`
  try {
    const parsed = new URL(pathPart, baseOrigin)
    if (parsed.origin !== baseOrigin) return null
    return parsed
  } catch {
    return null
  }
}

function truncateCloseReason(reason: string): string {
  const buf = Buffer.from(reason, 'utf8')
  if (buf.length <= MAX_CLOSE_REASON_BYTES) return reason
  let end = MAX_CLOSE_REASON_BYTES
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function isAllowedOrigin(origin: string, extraAllowed: readonly string[]): boolean {
  if (extraAllowed.includes(origin)) return true
  try {
    const parsed = new URL(origin)
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    )
  } catch {
    return false
  }
}

interface ExtractedAuth {
  token?: string
  viaSubprotocol: boolean
  hasWorkbenchSubprotocol: boolean
}

function extractRequestToken(req: IncomingMessage): ExtractedAuth {
  const rawProto = req.headers['sec-websocket-protocol']
  const offered =
    typeof rawProto === 'string'
      ? rawProto
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
  const hasWorkbenchSubprotocol = offered.includes(WORKBENCH_WS_SUBPROTOCOL)

  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return {
      token: auth.slice('Bearer '.length).trim(),
      viaSubprotocol: false,
      hasWorkbenchSubprotocol,
    }
  }

  for (const part of offered) {
    if (part.startsWith('wb-token.')) {
      return {
        token: part.slice('wb-token.'.length),
        viaSubprotocol: true,
        hasWorkbenchSubprotocol,
      }
    }
  }
  return { viaSubprotocol: false, hasWorkbenchSubprotocol }
}

function normalizeNodeTokens(
  raw: Record<string, string> | readonly WsNodeTokenEntry[] | undefined,
): NormalizedNodeToken[] | undefined {
  if (raw === undefined) return undefined
  if (Array.isArray(raw)) {
    return raw.map((entry) => ({
      token: entry.token,
      tenantId: normalizeTenantId(entry.tenantId),
      allowedNodeIds: entry.allowedNodeIds,
    }))
  }
  const out: NormalizedNodeToken[] = []
  for (const [tenantId, token] of Object.entries(raw)) {
    out.push({
      token,
      tenantId: normalizeTenantId(tenantId),
    })
  }
  return out
}

function hasTokenQueryParam(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === 'token') return true
  }
  return false
}

export class WsServerTransport implements TransportChannel {
  readonly kind = 'websocket'
  private readonly ws: WebSocket
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private closed = false
  private closing = false
  private handshakeCompleted = false

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data, isBinary) => {
      if (this.closed || this.closing) return
      if (isBinary) {
        this.failProtocol(1007, 'INVALID_JSON', 'Binary WebSocket frames are not allowed')
        return
      }
      const text = typeof data === 'string' ? data : data.toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        this.failProtocol(1007, 'INVALID_JSON', 'Malformed JSON frame')
        return
      }
      const res = validateWireFrame(parsed)
      if (!res.ok || !res.value) {
        this.failProtocol(1008, 'INVALID_FRAME', res.error ?? 'Invalid wire frame')
        return
      }
      for (const handler of this.frameHandlers) {
        handler(res.value)
      }
    })
    ws.on('close', (_code, reasonBuf) => {
      this.emitClose(reasonBuf ? reasonBuf.toString('utf8') : 'ws-closed')
    })
    ws.on('error', () => {
      // Followed by close
    })
  }

  private failProtocol(wsCode: 1007 | 1008, code: string, message: string): void {
    if (this.closed || this.closing) return
    this.closing = true
    const reason = truncateCloseReason(`${code}: ${message}`)

    const closeWs = () => {
      try {
        if (this.ws.readyState === 1 || this.ws.readyState === 0) {
          this.ws.close(wsCode, reason)
        }
      } catch {
        // Ignore close errors
      }
    }

    if (!this.handshakeCompleted && this.ws.readyState === 1) {
      const ackPayload = JSON.stringify({
        type: 'hello:ack',
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: { code, message },
      })
      try {
        this.ws.send(ackPayload, () => {
          closeWs()
        })
      } catch {
        closeWs()
      }
      this.emitClose(reason)
      return
    }

    this.emitClose(reason)
    closeWs()
  }

  private emitClose(reason?: string) {
    if (this.closed) return
    this.closed = true
    for (const handler of this.closeHandlers) {
      try {
        handler(reason)
      } catch {
        // Ignore close listener errors
      }
    }
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount
  }

  getBufferedBytes(): number {
    return this.ws.bufferedAmount
  }

  async send(frame: WireFrame, _opts?: TransportSendOptions): Promise<void> {
    if (this.closed || this.ws.readyState !== 1) {
      throw new Error('WsServerTransport is closed')
    }
    const payload = JSON.stringify(frame)
    await new Promise<void>((resolve, reject) => {
      this.ws.send(payload, (err) => {
        if (err) reject(err)
        else {
          if (frame.type === 'hello:ack' && frame.ok === true) {
            this.handshakeCompleted = true
          }
          resolve()
        }
      })
    })
  }

  onFrame(handler: (frame: WireFrame) => void): () => void {
    this.frameHandlers.add(handler)
    return () => this.frameHandlers.delete(handler)
  }

  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.emitClose('closed')
    try {
      this.ws.close(1000, 'normal closure')
    } catch {
      // Ignore
    }
  }
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    // Ignore
  } finally {
    socket.destroy()
  }
}

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

/**
 * Authenticated WebSocket + status HTTP gateway for remote device nodes (`remote-node` trust tier).
 */
export class WsGatewayServer {
  readonly adminToken: string
  readonly authToken: string
  private readonly nodeTokens?: NormalizedNodeToken[]
  private readonly bus: DeviceCapabilityBus
  private readonly host: string
  private readonly requestedPort: number
  private readonly allowedOrigins: string[]
  private readonly allowedHosts: string[]
  private readonly maxPayloadBytes: number
  private readonly handshakeTimeoutMs: number
  private httpServer?: Server
  private wss?: WebSocketServer
  private actualPort = 0

  constructor(bus: DeviceCapabilityBus, options: WsGatewayServerOptions = {}) {
    this.bus = bus
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.adminToken = options.adminToken ?? options.authToken ?? randomBytes(32).toString('hex')
    this.authToken = this.adminToken
    this.nodeTokens = normalizeNodeTokens(options.nodeTokens)
    this.allowedOrigins = options.allowedOrigins ?? []
    this.allowedHosts = options.allowedHosts ?? []
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000
  }

  get port(): number {
    return this.actualPort
  }

  get wsUrl(): string {
    return `ws://${formatUrlHost(this.host)}:${this.actualPort}/ws`
  }

  private authenticateWsToken(
    token: string | undefined,
  ): { ok: true; tenantId: string; allowedNodeIds?: readonly string[] } | { ok: false } {
    if (!token) return { ok: false }
    if (this.nodeTokens !== undefined) {
      let matched: NormalizedNodeToken | undefined
      for (const entry of this.nodeTokens) {
        if (entry.token && safeTokenEquals(token, entry.token)) {
          matched = entry
        }
      }
      if (!matched) return { ok: false }
      return {
        ok: true,
        tenantId: matched.tenantId,
        allowedNodeIds: matched.allowedNodeIds,
      }
    }
    if (safeTokenEquals(token, this.authToken)) {
      return { ok: true, tenantId: DEFAULT_TENANT_ID }
    }
    return { ok: false }
  }

  async start(): Promise<void> {
    if (this.httpServer) return

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
      handleProtocols: (protocols) => {
        // Echo ONLY the application subprotocol; NEVER echo wb-token.<secret> in HTTP 101!
        return protocols.has(WORKBENCH_WS_SUBPROTOCOL) ? WORKBENCH_WS_SUBPROTOCOL : false
      },
    })
    this.wss = wss

    const server = createServer((req, res) => {
      this.handleHttp(req, res)
    })
    this.httpServer = server

    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head, wss)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject)
        const addr = server.address()
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort
        resolve()
      })
    })
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const hostCheck = isAllowedHostHeader(
      req.headers.host,
      this.host,
      this.actualPort,
      this.allowedHosts,
    )
    if (!hostCheck.ok) {
      writeJson(res, hostCheck.missing ? 400 : 403, {
        ok: false,
        code: hostCheck.missing ? 'INVALID_HOST' : 'FORBIDDEN_HOST',
      })
      return
    }

    const url = parseRequestUrl(req.url, this.host, this.actualPort)
    if (!url) {
      writeJson(res, 400, { ok: false, code: 'INVALID_URL' })
      return
    }
    if (hasTokenQueryParam(url)) {
      writeJson(res, 400, { ok: false, code: 'TOKEN_IN_QUERY_FORBIDDEN' })
      return
    }

    const origin = req.headers.origin
    if (typeof origin === 'string' && !isAllowedOrigin(origin, this.allowedOrigins)) {
      writeJson(res, 403, { ok: false, code: 'FORBIDDEN_ORIGIN' })
      return
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      writeJson(res, 200, { ok: true })
      return
    }

    const { token } = extractRequestToken(req)
    if (!token || !safeTokenEquals(token, this.adminToken)) {
      writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED' })
      return
    }

    if (url.pathname === '/nodes' && req.method === 'GET') {
      writeJson(res, 200, { ok: true, nodes: this.bus.listNodes() })
      return
    }

    writeJson(res, 404, { ok: false, code: 'NOT_FOUND' })
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    const hostCheck = isAllowedHostHeader(
      req.headers.host,
      this.host,
      this.actualPort,
      this.allowedHosts,
    )
    if (!hostCheck.ok) {
      rejectUpgrade(socket, hostCheck.missing ? 400 : 403, hostCheck.missing ? 'Bad Request' : 'Forbidden Host')
      return
    }

    const url = parseRequestUrl(req.url, this.host, this.actualPort)
    if (!url) {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (hasTokenQueryParam(url)) {
      rejectUpgrade(socket, 400, 'TOKEN_IN_QUERY_FORBIDDEN')
      return
    }
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }

    const origin = req.headers.origin
    if (typeof origin === 'string' && !isAllowedOrigin(origin, this.allowedOrigins)) {
      rejectUpgrade(socket, 403, 'Forbidden Origin')
      return
    }

    const auth = extractRequestToken(req)
    if (auth.viaSubprotocol && !auth.hasWorkbenchSubprotocol) {
      rejectUpgrade(socket, 400, 'MISSING_WORKBENCH_SUBPROTOCOL')
      return
    }

    const verified = this.authenticateWsToken(auth.token)
    if (!verified.ok) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const transport = new WsServerTransport(ws)
      void this.bus
        .attachTransport(transport, {
          expectedTrustTier: 'remote-node',
          handshakeTimeoutMs: this.handshakeTimeoutMs,
          tenantId: verified.tenantId,
          allowedNodeIds: verified.allowedNodeIds,
        })
        .catch(() => {
          // Handshake errors already close the transport cleanly
        })
    })
  }

  async stop(): Promise<void> {
    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, 'gateway shutdown')
        } catch {
          // Ignore
        }
      }
      await new Promise<void>((resolve) => this.wss?.close(() => resolve()))
      this.wss = undefined
    }
    if (this.httpServer) {
      this.httpServer.closeAllConnections?.()
      await new Promise<void>((resolve) => this.httpServer?.close(() => resolve()))
      this.httpServer = undefined
    }
  }
}
