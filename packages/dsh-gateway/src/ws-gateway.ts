import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { validateWireFrame, type TransportChannel, type WireFrame } from '@workbench/protocol'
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

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      const res = validateWireFrame(parsed)
      if (!res.ok || !res.value) return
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
        else resolve()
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
    return `ws://${this.host}:${this.actualPort}/ws`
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
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.actualPort || 80}`)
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
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.actualPort || 80}`)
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
