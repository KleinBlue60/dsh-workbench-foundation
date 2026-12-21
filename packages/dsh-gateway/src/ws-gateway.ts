import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  PROTOCOL_VERSION,
  validateWireFrame,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import type { DeviceCapabilityBus } from './bus.js'

export interface WsGatewayServerOptions {
  host?: string
  port?: number
  authToken?: string
  allowedOrigins?: string[]
  maxPayloadBytes?: number
  handshakeTimeoutMs?: number
}

const DEFAULT_MAX_PAYLOAD = 4 * 1024 * 1024
const MAX_CLOSE_REASON_BYTES = 120

function formatUrlHost(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`
  }
  return host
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
  // Avoid splitting a multi-byte UTF-8 sequence
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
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

function extractRequestToken(req: IncomingMessage): { token?: string; subprotocol?: string } {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return { token: auth.slice('Bearer '.length).trim() }
  }
  const rawProto = req.headers['sec-websocket-protocol']
  if (typeof rawProto === 'string') {
    for (const part of rawProto.split(',').map((s) => s.trim())) {
      if (part.startsWith('wb-token.')) {
        return { token: part.slice('wb-token.'.length), subprotocol: part }
      }
    }
  }
  return {}
}

class WsServerTransport implements TransportChannel {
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

  async send(frame: WireFrame): Promise<void> {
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

/**
 * Authenticated WebSocket + status HTTP gateway for remote device nodes (`remote-node` trust tier).
 */
export class WsGatewayServer {
  readonly authToken: string
  private readonly bus: DeviceCapabilityBus
  private readonly host: string
  private readonly requestedPort: number
  private readonly allowedOrigins: string[]
  private readonly maxPayloadBytes: number
  private readonly handshakeTimeoutMs: number
  private httpServer?: Server
  private wss?: WebSocketServer
  private actualPort = 0

  constructor(bus: DeviceCapabilityBus, options: WsGatewayServerOptions = {}) {
    this.bus = bus
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.authToken = options.authToken ?? randomBytes(32).toString('hex')
    this.allowedOrigins = options.allowedOrigins ?? []
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000
  }

  get port(): number {
    return this.actualPort
  }

  get wsUrl(): string {
    return `ws://${formatUrlHost(this.host)}:${this.actualPort}/ws`
  }

  async start(): Promise<void> {
    if (this.httpServer) return

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
      handleProtocols: (protocols) => {
        for (const p of protocols) {
          if (p.startsWith('wb-token.')) return p
        }
        return false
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
    const url = parseRequestUrl(req.url, this.host, this.actualPort)
    if (!url) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'INVALID_URL' }))
      return
    }
    if (url.searchParams.has('token')) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'TOKEN_IN_QUERY_FORBIDDEN' }))
      return
    }

    const origin = req.headers.origin
    if (typeof origin === 'string' && !isAllowedOrigin(origin, this.allowedOrigins)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'FORBIDDEN_ORIGIN' }))
      return
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    const { token } = extractRequestToken(req)
    if (!token || !safeTokenEquals(token, this.authToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }))
      return
    }

    if (url.pathname === '/nodes' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, nodes: this.bus.listNodes() }))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }))
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    const url = parseRequestUrl(req.url, this.host, this.actualPort)
    if (!url) {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (url.searchParams.has('token')) {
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

    const { token } = extractRequestToken(req)
    if (!token || !safeTokenEquals(token, this.authToken)) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const transport = new WsServerTransport(ws)
      void this.bus
        .attachTransport(transport, {
          expectedTrustTier: 'remote-node',
          handshakeTimeoutMs: this.handshakeTimeoutMs,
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
